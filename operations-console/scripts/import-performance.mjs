#!/usr/bin/env node
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const PREVIEWS = join(homedir(), 'orca/previews');
const PACKAGE = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const DESTINATION = join(PACKAGE, 'performance');
const BOARD_SPECS = [
  { source: 'boss', output: '', pages: ['boss.html', 'boss-m.html'], script: 'boss-m.js' },
  { source: 'boss-mgr', output: 'boss-mgr', pages: ['boss.html', 'index.html'], script: 'boss-mgr.js' },
];
const VENDOR = 'assets/vendor/echarts.min.js';
const STYLESHEET = 'assets/boss-m.css';
const ADAPTER = 'assets/performance-adapter.js';
const LIMIT = 4 * 1024 * 1024;

class ImportError extends Error {}
function requireSafe(condition, message) {
  if (!condition) throw new ImportError(message);
}

function sameEntry(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function directoryChain(path) {
  let current = sep;
  const chain = [];
  for (const segment of path.slice(sep.length).split(sep)) {
    current = join(current, segment);
    const entry = await lstat(current);
    requireSafe(entry.isDirectory(), '目录无效或包含符号链接');
    chain.push([current, entry]);
  }
  requireSafe(await realpath(path) === path, '目录解析后越界');
  return chain;
}

async function verifyChain(chain) {
  for (const [path, expected] of chain) {
    const entry = await lstat(path);
    requireSafe(entry.isDirectory() && sameEntry(entry, expected), '目录在导入期间发生变化');
  }
}

async function readAllowed(root, allowed, relative) {
  requireSafe(allowed.has(relative), '输入文件不在白名单内');
  const path = join(root, relative);
  const chain = await directoryChain(dirname(path));
  const before = await lstat(path);
  requireSafe(before.isFile() && before.nlink === 1 && before.size <= LIMIT, '输入文件类型、链接数或大小无效');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const entry = await handle.stat();
    requireSafe(entry.isFile() && entry.nlink === 1 && sameEntry(entry, before), '输入文件在打开时发生变化');
    await verifyChain(chain);
    requireSafe(await realpath(path) === path, '输入文件解析后越界');
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(path);
    await verifyChain(chain);
    requireSafe(offset === before.size && sameEntry(current, after) && current.nlink === 1 &&
      before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, '输入文件在读取期间发生变化');
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

const ENTITIES = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', '\u00a0'],
  ['colon', ':'], ['sol', '/'], ['bsol', '\\'], ['tab', '\t'], ['newline', '\n'],
]);

function decodeEntities(value) {
  return value.replace(/&#(x[0-9a-f]+|\d+);?|&([a-z][a-z0-9]+);/gi, (entity, number, name) => {
    if (name) return ENTITIES.get(name.toLowerCase()) ?? entity;
    const code = number[0].toLowerCase() === 'x' ? Number.parseInt(number.slice(1), 16) : Number(number);
    requireSafe(code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff), '字符引用无效');
    return String.fromCodePoint(code);
  });
}

function inspectText(value, kind) {
  // 内容检查用于拦截可识别的敏感模式，不能替代对未标注姓名或图片像素的审查。
  const decoded = decodeEntities(value)
    .replace(/\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2}))/gi, (original, ...parts) => {
      const code = Number.parseInt(parts.slice(0, 3).find(Boolean), 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : original;
    })
    .replace(/(?:%[\da-f]{2})+/gi, (encoded) => {
      try { return decodeURIComponent(encoded); } catch { return encoded; }
    })
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');

  const personal = /[\w.%+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,63}\b|(?<!\d)(?:\+?86[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)|(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX](?!\d)/i;
  const identifiers = /(?:姓名|身份证(?:号)?|手机号(?:码)?|联系方式|微信号|住址|(?:real.?name|full.?name|phone(?:Number)?|e-?mail|home.?address|wechat.?id|id.?card)\b)["']?\s*[:=：]\s*["']?\s*(?:[\p{L}\p{N}]{2,})/iu;
  const credentials = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|(?:sb_(?:secret|publishable)_|sk_(?:live|test)_|ghp_|github_pat_|sk-proj-)[\w-]{8,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+[\w.-]{12,}|\b(?:api[_-]?key|anon[_-]?key|service[_-]?role[_-]?key|access[_-]?token|secret(?:[_-]?key)?|password)\b["']?\s*[:=]\s*["'][^"'\s]{6,}/i;
  requireSafe(!personal.test(decoded) && !identifiers.test(decoded) && !credentials.test(decoded), '发现疑似个人信息或凭据');
  if (kind === 'vendor') return;

  const persisted = /\b(?:__INITIAL_STATE__|__NEXT_DATA__|__PRELOADED_STATE__|__DATA__|(?:\w*Snapshot|seedData|mockData|initialData|cachedData|rawData|fallbackData|dataset|records|rows|customers|students|members|staff|teams|channels|summary|trend|data)\b)["']?\s*[:=]\s*(?:\[\s*[{["'\d-]|\{\s*["'\w][$\w "'-]*:)/i;
  const recordLiteral = /(?:\[\s*\{|[{,])\s*["']?(?:customerName|studentName|memberName|coachName|ownerName|targetAmount|actualAmount|achievementRate|手机号|姓名|学员姓名)["']?\s*:\s*(?:["'`][^"'`]+|[+-]?\d)/i;
  const encodedBlob = /\b(?:data:[\w.+/-]+[;,]|base64[,;]|(?:atob|decodeURIComponent|JSON\.parse)\s*\(\s*["'`])|["'`][A-Za-z\d+/_=-]{120,}["'`]/i;
  const references = /(?:\b(?:snapshot|backup|dump|export|fixture|seed)[_./-][\w.-]+\.(?:json|csv|xlsx?|sql|zip|bak)\b|\b[\w.-]+\.(?:json|csv|xlsx?|sql|zip|bak)(?:[?#][^"'\s]*)?["'`])/i;
  requireSafe(!persisted.test(decoded), '发现疑似快照');
  requireSafe(!recordLiteral.test(decoded), '发现疑似个人或业绩记录');
  requireSafe(!encodedBlob.test(decoded), '发现疑似编码载荷');
  requireSafe(!references.test(decoded), '发现疑似数据文件引用');
}

function decodeText(bytes) {
  const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  requireSafe(!value.includes('\0'), '文本含有无效字符');
  return value;
}

function textFile(bytes, kind) {
  const value = decodeText(bytes);
  inspectText(value, kind);
  return value;
}

// 保留 JPEG 图像编码段，丢弃 APP 和注释段中的 EXIF、XMP、缩略图等元数据。
function sanitizeLogo(bytes) {
  const valid = (condition) => requireSafe(condition, '标志图片不是受支持的 JPEG');
  valid(bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8);
  const parts = [bytes.subarray(0, 2)];
  let index = 2;
  let frame = false;
  let scan = false;
  while (index < bytes.length) {
    valid(bytes[index] === 0xff);
    while (bytes[index] === 0xff) index++;
    const marker = bytes[index++];
    if (marker === 0xd9) {
      valid(frame && scan && index === bytes.length);
      parts.push(Buffer.from([0xff, marker]));
      return Buffer.concat(parts);
    }
    const metadata = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    valid(metadata || [0xc0, 0xc1, 0xc2, 0xc4, 0xda, 0xdb, 0xdd].includes(marker));
    valid(index + 2 <= bytes.length);
    const size = bytes.readUInt16BE(index);
    valid(size >= 2 && index + size <= bytes.length);
    if (marker >= 0xc0 && marker <= 0xc2) {
      valid(!frame && size >= 11);
      const height = bytes.readUInt16BE(index + 3);
      const width = bytes.readUInt16BE(index + 5);
      valid(width > 0 && height > 0 && width * height <= 16_000_000);
      frame = true;
    }
    if (!metadata) parts.push(Buffer.from([0xff, marker]), bytes.subarray(index, index + size));
    index += size;
    if (marker === 0xda) {
      valid(frame);
      scan = true;
      const start = index;
      while (index < bytes.length) {
        if (bytes[index++] !== 0xff) continue;
        const next = bytes[index];
        if (next === 0 || (next >= 0xd0 && next <= 0xd7)) {
          index++;
          continue;
        }
        index--;
        break;
      }
      parts.push(bytes.subarray(start, index));
    }
  }
  valid(false);
}

function localReference(value, from, allowed) {
  requireSafe(/^(?:[\w.-]+\/)*[\w.-]+$/.test(value), '发现外部或不受支持的资源引用');
  const target = posix.normalize(posix.join(posix.dirname(from), value));
  requireSafe(allowed.has(target), '资源引用不在对应看板的白名单内');
  return target;
}

function cssFor(css, from, output, allowed) {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  requireSafe(!/\\|@import\b|(?:image-set|expression|src)\s*\(/i.test(withoutComments), '样式包含不受支持的资源语法');
  const rewritten = withoutComments.replace(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^"'()\s]+))\s*\)/gi,
    (_, doubleQuoted, singleQuoted, bare) => {
      const target = localReference(doubleQuoted ?? singleQuoted ?? bare, from, allowed);
      requireSafe(target === 'logo.jpg', '样式引用了非图片资源');
      return `url("${posix.relative(posix.dirname(output), target)}")`;
    });
  requireSafe(!/\burl\s*\(/i.test(rewritten.replace(/url\("\.\.\/logo\.jpg"\)|url\("logo\.jpg"\)/g, '')),
    '样式包含无法解析的资源引用');
  return rewritten;
}

function validateScript(code, vendor = false) {
  inspectText(code, vendor ? 'vendor' : 'script');
  requireSafe(!/\b(?:createClient|supabase|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|SharedWorker|Worker)\b|\b(?:eval|Function|import|fetch)\s*\(|https?:\/\/|\bsourceMappingURL\s*=|\b(?:innerHTML|outerHTML)\s*\+?=\s*['"`][^\r\n]*<(?:script|iframe|object)\b/i.test(code) ||
    (vendor && !/\b(?:createClient|supabase|sourceMappingURL)\b/.test(code)), '脚本引用了不受支持的执行入口或远程依赖');
  try { new Script(code); } catch { throw new ImportError('只支持可独立解析的经典 JavaScript 脚本'); }
}

function escapeAttribute(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function attributesOf(source) {
  const attributes = new Map();
  const attribute = /\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<=`>]+)))?/y;
  let offset = 0;
  while (source.slice(offset).trim()) {
    attribute.lastIndex = offset;
    const match = attribute.exec(source);
    requireSafe(match, 'HTML 属性格式不受支持');
    offset = attribute.lastIndex;
    const [, raw, doubleQuoted, singleQuoted, bare] = match;
    const name = raw.toLowerCase();
    requireSafe(!attributes.has(name) && /^[\w:-]+$/.test(name), 'HTML 属性重复或无效');
    const value = doubleQuoted ?? singleQuoted ?? bare;
    attributes.set(name, value === undefined ? null : decodeEntities(value));
  }
  return attributes;
}

const ADAPTER_JS = `(() => {
  'use strict';

  function escHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]);
  }
  async function getSnapshot(view, range) {
    const mount = location.pathname.startsWith('/assessment/') ? '/assessment' : '';
    const endpoint = new URL(mount + '/api/performance/snapshot', location.origin);
    endpoint.search = new URLSearchParams({ view, range });
    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (result?.success !== true || !result.data || typeof result.data !== 'object') throw new Error();
      return result.data;
    } catch {
      throw new Error('无法读取业绩数据');
    }
  }

  Object.defineProperty(window, 'performanceAdapter', {
    value: Object.freeze({ getSnapshot, escHtml }),
  });
})();\n`;

function isReplacedScript(src) {
  if (/^(?:\.\/)?(?:assets\/)?cloud\.js(?:\?[^#\s]*)?$/i.test(src)) return true;
  if (/^(?:\.\/)?(?:assets\/(?:vendor\/)?)?supabase(?:-js)?(?:\.min)?\.js$/i.test(src)) return true;
  return /^(?:https:)?\/\/(?:cdn\.jsdelivr\.net\/npm\/|unpkg\.com\/)@supabase\/supabase-js(?:@[\d.a-z-]+)?(?:\/[\w./-]+)?$/i.test(src);
}

const URL_ATTRIBUTES = new Set(['src', 'href', 'xlink:href', 'srcset', 'imagesrcset', 'action', 'formaction',
  'poster', 'ping', 'background', 'cite', 'longdesc', 'manifest', 'data', 'profile', 'archive', 'codebase', 'usemap']);
const FORBIDDEN_TAGS = new Set(['base', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'template', 'noscript', 'plaintext', 'xmp', 'listing', 'textarea', 'foreignobject', 'animate',
  'animatetransform', 'animatemotion', 'set', 'discard', 'audio', 'video', 'source', 'track']);

function transformPage(html, page, allowed, files) {
  const prefix = page.slice(0, -5);
  const generatedCss = `assets/${prefix}-inline.css`;
  const generatedEvents = `assets/${prefix}-events.js`;
  const rules = [];
  const handlers = [];
  const chunks = [];
  const visibleText = [];
  let scripts = 0;
  let head = false;
  let body = false;
  let closedBody = false;

  const tokens = /<!--[\s\S]*?-->|<!doctype\s+html\s*>|<\/?[a-z][\w:-]*(?=\s|\/?>)(?:"[^"]*"|'[^']*'|[^"'<>])*>|[^<]+|</giy;
  const render = (tag, attributes, tail) => `<${tag}${[...attributes].map(([name, value]) =>
    value === null ? ` ${name}` : ` ${name}="${escapeAttribute(value)}"`).join('')}${tail}>`;

  while (tokens.lastIndex < html.length) {
    const match = tokens.exec(html);
    requireSafe(match, 'HTML 结构不受支持');
    const token = match[0];
    if (token.startsWith('<!--')) continue;
    if (!token.startsWith('<') || /^<!doctype\s+html\s*>$/i.test(token)) {
      chunks.push(token);
      if (!token.startsWith('<')) visibleText.push(token);
      continue;
    }

    const parts = /^<(\/?)([\w:-]+)([\s\S]*?)(\/?)>$/.exec(token);
    requireSafe(parts, 'HTML 标签格式不受支持');
    const [, closing, rawTag, rawAttributes, slash] = parts;
    const tag = rawTag.toLowerCase();
    requireSafe(!FORBIDDEN_TAGS.has(tag) && !tag.includes(':'), 'HTML 含有不允许的元素');

    if (closing) {
      requireSafe(!rawAttributes.trim() && !slash && tag !== 'script' && tag !== 'style', 'HTML 结束标签无效');
      if (tag === 'body') {
        requireSafe(body && !closedBody, 'HTML 正文结构无效');
        closedBody = true;
        chunks.push(handlers.length ? `<script src="${generatedEvents}"></script>` : '');
      }
      chunks.push(`</${tag}>`);
      continue;
    }

    const attributes = attributesOf(rawAttributes);
    if (tag === 'script' || tag === 'style' || tag === 'title') {
      const endTag = new RegExp(`</${tag}\\s*>`, 'gi');
      endTag.lastIndex = tokens.lastIndex;
      const end = endTag.exec(html);
      requireSafe(end && !slash, 'HTML 原始文本元素缺少结束标签');
      const contents = html.slice(tokens.lastIndex, end.index);
      tokens.lastIndex = endTag.lastIndex;

      if (tag === 'title') {
        requireSafe(attributes.size === 0, '标题属性不受支持');
        chunks.push(`<title>${escapeAttribute(decodeEntities(contents))}</title>`);
        continue;
      }
      if (tag === 'style') {
        requireSafe([...attributes].every(([name, value]) => name === 'type' && value === 'text/css'), '内联样式属性不受支持');
        const file = `assets/${prefix}-style-${rules.length + files.size}.css`;
        files.set(file, cssFor(contents, page, file, allowed));
        chunks.push(`<link rel="stylesheet" href="${file}">`);
        continue;
      }

      const src = attributes.get('src');
      requireSafe(!attributes.has('src') || (src && !contents.trim()), '外部脚本标签格式无效');
      if (src && isReplacedScript(src)) continue;
      const type = attributes.get('type')?.trim().toLowerCase();
      requireSafe(!attributes.has('type') || ['text/javascript', 'application/javascript', ''].includes(type), '只支持经典脚本');
      requireSafe([...attributes.keys()].every((name) => ['src', 'type', 'defer', 'async', 'integrity', 'crossorigin', 'referrerpolicy'].includes(name)),
        '脚本属性不受支持');
      if (src) {
        const target = localReference(src, page, allowed);
        requireSafe(target.endsWith('.js'), '脚本引用不是白名单 JavaScript');
        const timing = ['defer', 'async'].filter((name) => attributes.has(name)).map((name) => ` ${name}`).join('');
        chunks.push(`<script src="${target}"${timing}></script>`);
      } else {
        const file = `assets/${prefix}-inline-${++scripts}.js`;
        const code = stripSourceMap(adaptBoardScript(contents));
        validateScript(code);
        files.set(file, code);
        chunks.push(`<script src="${file}"></script>`);
      }
      continue;
    }

    if (tag === 'head') {
      requireSafe(!head && !body && !slash, 'HTML 文档头结构无效');
      head = true;
      chunks.push('<head>', `<script src="${ADAPTER}"></script>`);
      continue;
    }
    if (tag === 'body') {
      requireSafe(head && !body && !slash, 'HTML 正文结构无效');
      body = true;
    }
    if (tag === 'meta') {
      const robots = attributes.size === 2 && attributes.get('name') === 'robots' &&
        /^noindex,\s*nofollow$/.test(attributes.get('content') ?? '');
      requireSafe([...attributes.keys()].every((name) => ['charset', 'name', 'content'].includes(name)) &&
        (robots || attributes.has('charset') || ['viewport', 'theme-color', 'color-scheme'].includes(attributes.get('name')?.toLowerCase())),
      'HTML 含有不允许的元信息');
    }
    if (tag === 'link') {
      const rel = attributes.get('rel')?.toLowerCase();
      requireSafe(rel === 'stylesheet' || rel === 'icon', 'HTML 含有不允许的链接类型');
      const target = localReference(attributes.get('href') ?? '', page, allowed);
      requireSafe(target === (rel === 'stylesheet' ? STYLESHEET : 'logo.jpg'), 'HTML 链接引用了错误的资源类型');
    }
    requireSafe(!attributes.has('srcdoc') && !attributes.has('is') && !attributes.has('data-performance-import') &&
      ![...attributes.keys()].some((name) => name.startsWith('xmlns:')), 'HTML 含有不允许的属性');

    const id = String(chunks.length);
    for (const [name, value] of [...attributes]) {
      if (name.startsWith('on')) {
        requireSafe(!closedBody && /^[a-z]+$/.test(name) && value, 'HTML 事件属性格式无效');
        const event = name.slice(2);
        const receiver = tag === 'body' && /^(?:load|error|resize|scroll|unload|beforeunload|hashchange|popstate)$/.test(event)
          ? 'window' : 'element';
        const callback = `function (event) {\n${value}\n}`;
        handlers.push(`{\n  const element = document.querySelector('[data-performance-import="${id}"]');\n  if (element) ${receiver}.addEventListener(${JSON.stringify(event)}, function (event) {\n    if ((${callback}).call(element, event) === false) event.preventDefault();\n  });\n}`);
        attributes.delete(name);
        attributes.set('data-performance-import', id);
      } else if (name === 'style') {
        const declarations = cssFor(value ?? '', page, generatedCss, allowed);
        requireSafe(!/[{}@]/.test(declarations), 'HTML 内联样式格式不受支持');
        rules.push(`[data-performance-import="${id}"][data-performance-import] { ${declarations} }`);
        attributes.delete(name);
        attributes.set('data-performance-import', id);
      } else if (URL_ATTRIBUTES.has(name)) {
        const reference = value ?? '';
        if (tag === 'a' && name === 'href' && /^(?:#[\w.:-]*)?$/.test(reference)) continue;
        const target = localReference(reference, page, allowed);
        requireSafe((tag === 'link' && name === 'href') || (tag === 'img' && name === 'src' && target === 'logo.jpg') ||
          (tag === 'a' && name === 'href' && target.endsWith('.html')), 'HTML 资源属性不在白名单内');
        attributes.set(name, target);
      } else if (value && /(?:url\s*\(|javascript\s*:|data\s*:|https?:\/\/)/i.test(value)) {
        requireSafe(name === 'xmlns' && value === 'http://www.w3.org/2000/svg', 'HTML 含有不受支持的属性引用');
      }
    }
    chunks.push(render(tag, attributes, slash));
  }

  requireSafe(head && body && closedBody, 'HTML 需要显式文档头和正文');
  inspectText(visibleText.join(' '), 'html');
  if (handlers.length) {
    const code = handlers.join('\n');
    validateScript(code);
    files.set(generatedEvents, code);
  }
  if (rules.length) {
    files.set(generatedCss, rules.join('\n'));
    const endHead = chunks.indexOf('</head>');
    requireSafe(endHead >= 0, 'HTML 文档头缺少结束标签');
    chunks.splice(endHead, 0, `<link rel="stylesheet" href="${generatedCss}">`);
  }
  return chunks.join('');
}


function adaptBoardScript(code) {
  if (!code.includes("db.from('wecom_deals')")) return code;
  // These source blocks are intentionally discarded before the remaining code is validated.
  const replaceRequired = (pattern, replacement) => {
    requireSafe(pattern.test(code), '看板中的已知查询或筛选结构已变化');
    code = code.replace(pattern, replacement);
  };
  replaceRequired(/^[ \t]*async function readPages\(query\) \{[\s\S]*?^[ \t]*\}\n(?=\n\s*function rangeBounds)/m, '');
  replaceRequired(/^[ \t]*const db = window\.cloud\.database;\r?\n/m, '');
  replaceRequired(/const \[deals, staff, targets, logs, yesterdayLogs, metaRows\] = await Promise\.all\(\[[\s\S]*?\n\s*\]\);\n\s*const meta = metaRows\[0\]\?\.value;/,
    'const { deals, staff, targets, logs, yesterdayLogs, meta, policy } = await window.performanceAdapter.getSnapshot(view, range);');
  replaceRequired(/^[ \t]*const MANAGER_NAMES = \[[^\r\n]*\r?\n/m, '');
  code = code.replace(/!window\.isTestStaff\(person\) && !MANAGER_NAMES\.includes\(person\.name\)/g, '!person.is_test && !person.exclude_ranking')
    .replace(/person\.active === true && person\.is_test === false && !window\.isTestStaff\(person\)/g, 'person.active === true && !person.is_test')
    .replace(/staff\.filter\(window\.isTestStaff\)/g, 'staff.filter(person => person.is_test)')
    .replace(/ && !window\.isTestStaff\(deal\)/g, '')
    .replace(/^[ \t]*if \(!window\.cloud\?\.database\) throw new Error\([^\r\n]*\r?\n/m, '')
    .replace(/load\(currentView, window\.getShanghaiDateKey\(new Date\(\)\)\)/g, 'load(currentView)')
    .replace(/\bescHtml\(/g, 'window.performanceAdapter.escHtml(')
    .replace(/\bmap\(escHtml\)/g, 'map(window.performanceAdapter.escHtml)')
    .replace(/\bload\(view, today\) \{/, 'load(view) {')
    .replace(/(const range = view === 'year' \? 'month' : currentRange;)/,
      '$1\n  const { today, deals, staff, targets, logs, yesterdayLogs, meta, policy } = await window.performanceAdapter.getSnapshot(view, range);')
    .replace(/\s*const \{ deals, staff, targets, logs, yesterdayLogs, meta, policy \} = await window\.performanceAdapter\.getSnapshot\(view, range\);/, '')
    .replace(/^ *\/\/ (?:12 月|Supabase|PostgREST|单位|2027|经理版|总监版)[^\n]*\n/gm, '')
    .replace(/^ *const (?:MONTHLY_TIER_TARGETS|ANNUAL_TARGETS) = [\[{][\s\S]*?^[ \t]*[\]}];\n/gm, '')
    .replace(/^ *const MANAGER_(?:DEPT_BASELINE|TIER_AMOUNTS) = [^\n]+\n/gm, '')
    .replace(/const deptGoals = new Map\(targets\.filter\([\s\S]*?\[row\.dept, decimal\.parse\(row\.target_value\)\]\)\);/,
      'const deptGoals = new Map(DEPARTMENTS.map(dept => [dept.name, decimal.parse(policy.december.baseline)]));')
    .replace(/, (?:'114300\.00'|'123100\.00'|'114300'|'123100'|MANAGER_DEPT_BASELINE)(?=,|\n)/g, '')
    .replace(/, \.\.\.MANAGER_TIER_AMOUNTS/g, '')
    .replace(/decimal\.parse\((?:'114300(?:\.00)?'|'123100(?:\.00)?'|MANAGER_DEPT_BASELINE)\)/g, 'decimal.parse(policy.december.baseline)')
    .replace(/decimal\.parse\(ANNUAL_TARGETS\[dept\.name\]\[(0|index)\]\)/g,
      "(policy.annualTargets[dept.role]?.[$1] == null ? null : decimal.parse(policy.annualTargets[dept.role][$1]))")
    .replace(/const \{ view, period, today, summaries, decimal(, meta)? \} = data;/g,
      'const { view, period, today, summaries, decimal$1, policy } = data;')
    .replace(/(const levels = TIERS\.map)/g,
      "if (summaries.some(dept => !policy.annualTargets[dept.role]?.every(value => value !== null))) {\n    $('next-tier').textContent = '年度目标待配置';\n    $('tiers').replaceChildren();\n    return;\n  }\n  $1")
    .replace(/(renderMonthlyTiers\(actual, decimal, timeProgress, totalDays - elapsedDays, summaries\);)/g,
      "$1\n    const target = document.createElement('p');\n    target.className = 'muted december-target';\n    target.textContent = `12月目标 ${policy.december.tier}% · 单部门 ${formatInt.format(Number(policy.december.amount))} 元`;\n    $('tierbar').prepend(target);")
    .replace(/(if \(id !== requestId\) return;\n)(\s*)renderOverview\(data\);/,
      "$1$2$('dashboard').hidden = false;\n$2renderOverview(data);")
    .replace(/(if \(id !== requestId\) return;\n)(\s*)if \(!synced\.dateTime\)/,
      "$1$2$('dashboard').hidden = true;\n$2if (!synced.dateTime)")


    .replaceAll('window.WORKLOAD_METRICS[role]', 'data.workloadMetrics[role]')
    .replace(/const ANNUAL_PERSONAL_TARGETS = \{\};\s*/, '')
    .replaceAll('ANNUAL_PERSONAL_TARGETS', 'policy.annualPersonalTargets')
    .replace(/\.\.\.Object\.values\(policy\.annualPersonalTargets\),/g,
      '$& policy.december.baseline, ...Object.values(policy.annualTargets).flat().filter(Boolean),')
    .replace(/workMonth, decimal, summaries, ranking, meta, anomalies,/g,
      '$& policy, workloadMetrics: policy.workloadMetrics,');
  return code;
}

function stripSourceMap(code) {
  return code.replace(/(?:^|\n)[\t ]*\/\/[#@][\t ]*sourceMappingURL=[^\r\n]*(?=\s*$)/, '\n');
}

async function prepareBoard(spec) {
  const script = `assets/${spec.script}`;
  const allowed = new Set([...spec.pages, STYLESHEET, script, VENDOR, 'logo.jpg']);
  const root = join(PREVIEWS, spec.source);
  const files = new Map();
  for (const relative of allowed) {
    const bytes = await readAllowed(root, allowed, relative);
    if (relative === 'logo.jpg') {
      files.set(relative, sanitizeLogo(bytes));
    } else if (relative.endsWith('.html')) {
      const html = decodeText(bytes).replace(/<noscript>[\s\S]*?<\/noscript>/gi, '');
      // HTML 中逐个分析脚本和样式；静态表格只允许表头，业务行由运行时渲染。
      requireSafe(!/<td(?:\s|>)/i.test(html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')), 'HTML 含有疑似业务数据表格');
      files.set(relative, transformPage(html, relative, allowed, files));
    } else if (relative.endsWith('.css')) {
      files.set(relative, cssFor(textFile(bytes, 'css'), relative, relative, allowed));
    } else {
      const code = stripSourceMap(relative === VENDOR ? textFile(bytes, 'vendor') : adaptBoardScript(decodeText(bytes)));
      validateScript(code, relative === VENDOR);
      files.set(relative, code);
    }
  }
  files.set(ADAPTER, ADAPTER_JS);
  return [...files].map(([relative, body]) => [posix.join(spec.output, relative), body]);
}

async function writePrivate(files) {
  const packageChain = await directoryChain(PACKAGE);
  const directories = new Map();
  const created = [];
  const createDirectory = async (path) => {
    await verifyChain(directories.get(dirname(path)) ?? packageChain);
    await mkdir(path, { mode: 0o700 });
    const chain = await directoryChain(path);
    directories.set(path, chain);
    created.push([path, chain.at(-1)[1]]);
  };
  await createDirectory(DESTINATION);
  try {
    for (const [relative, content] of files) {
      const path = resolve(DESTINATION, relative);
      requireSafe(path.startsWith(DESTINATION + sep), '输出路径越界');
      const pieces = relative.split('/');
      let parent = DESTINATION;
      for (const piece of pieces.slice(0, -1)) {
        parent = join(parent, piece);
        if (!directories.has(parent)) await createDirectory(parent);
      }
      await verifyChain(directories.get(parent));
      const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        created.push([path, await handle.stat()]);
        await verifyChain(directories.get(parent));
        await handle.writeFile(content);
        await verifyChain(directories.get(parent));
        const current = await lstat(path);
        requireSafe(current.isFile() && current.nlink === 1 && sameEntry(current, await handle.stat()), '输出文件在写入期间发生变化');
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    for (const [path, expected] of created.reverse()) {
      try {
        await verifyChain(directories.get(dirname(path)) ?? packageChain);
        const current = await lstat(path);
        if (sameEntry(expected, current) && current.isDirectory()) await rmdir(path);
        if (sameEntry(expected, current) && current.isFile() && current.nlink === 1) await unlink(path);
      } catch {
        // 遇到并发修改时保留现场，避免删除不属于此次导入的内容。
      }
    }
    throw error;
  }
}

try {
  requireSafe(process.argv.length === 2, '该工具使用固定路径，不接受参数');
  requireSafe(constants.O_NOFOLLOW && constants.O_NONBLOCK, '当前系统不支持安全打开文件');
  await directoryChain(PACKAGE);
  const existing = await lstat(DESTINATION).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  requireSafe(!existing || existing.isDirectory(), '目标目录不安全');
  const files = [];
  for (const spec of BOARD_SPECS) {
    try { files.push(...await prepareBoard(spec)); }
    catch (error) {
      if (error instanceof ImportError) throw new ImportError(spec.source + '：' + error.message);
      throw error;
    }
  }
  if (existing) {
    const expected = new Set(files.map(([relative]) => relative));
    for (const [relative, content] of files) {
      const actual = await readAllowed(DESTINATION, expected, relative);
      requireSafe(actual.equals(Buffer.from(content)), '目标文件与安全导入结果不同');
    }
    console.log('业绩看板离线导入校验通过。');
  } else {
    await writePrivate(files);
    console.log('业绩看板离线导入完成。');
  }
} catch (error) {
  const reason = error instanceof ImportError ? error.message
    : error?.code === 'EEXIST' ? '目标已存在或发生并发写入'
      : '文件不可用、格式无效或目录无法安全写入';
  console.error(`业绩看板离线导入中止：${reason}。`);
  process.exitCode = 1;
}
