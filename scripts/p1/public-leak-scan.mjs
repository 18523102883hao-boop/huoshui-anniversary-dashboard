#!/usr/bin/env node
/**
 * PUBLIC 仓库防泄露扫描（零外部依赖）。
 *
 * 扫描范围：git 跟踪文件 + 工作区待入库（未忽略）文件中的文本文件。
 * 拦截类别：
 *  1. phone            真实中国大陆 11 位手机号（仅窄白名单内合成占位号放行）
 *  2. private_key      PEM 私钥块
 *  3. jwt              JWT 字面量
 *  4. bearer           Bearer token 字面量（仅测试内合成 token 放行）
 *  5. secret_prefix    常见密钥前缀（sk-/wbpk_/sbp_/sb_secret_/ghp_/AKIA/xox 等；公开前端 publishable key 仅 cloud.js 放行）
 *  6. local_user_path  /Users/<name>/ 本机用户绝对路径
 *  7. internal_locator 内部文档定位符（Orca 交付物目录、外部归档卷、临时草案目录、内部方案文档名）
 *  8. wecom_docid      企微智能表格文档定位符（s3_ 前缀长 ID 或 DOC_ID/docid 字段长字面量赋值）
 *
 * 白名单原则：逐条列出精确字面量与原因，并限定到窄路径范围；任何新增条目必须在评审中说明原因。
 * 日志原则：命中只输出规则名、仓内相对路径、行号与遮盖长度（<redacted len=N>），绝不回显原值或上下文。
 * 自身豁免：无整文件豁免；规则与白名单字面量均以不会触发自身规则的等价写法构建，扫描器本身同样接受全量扫描。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 公开 GitHub 仓库命名空间（已在仓库 URL 中公开，属于公开标识而非联系方式；分段拼接仅避免源码自触发手机号规则） */
export const PUBLIC_GITHUB_HANDLES = Object.freeze([['1852310', '2883hao-boop'].join('')]);

/** 合成占位手机号仅允许出现在测试/夹具/本地 mock/脚本文档中（扫描器自身不在豁免内） */
export const SYNTHETIC_PHONE_FILES = /^(?:operations-console\/(?:test|e2e|scripts|docs)\/|operations-console\/README\.md$|operations-console\/src\/douyin-core\.mjs$|tests\/)/;

/** 合成 Bearer token 仅允许出现在测试目录中（扫描器自身不在豁免内） */
export const SYNTHETIC_TEST_FILES = /^(?:operations-console\/test\/|tests\/)/;

const DEMO_PHONE_REASON = '合成演示账号占位号（138000000xx 系列，仅用于本地 mock / E2E / 文档示例）';
const FIXTURE_PHONE_REASON = '单元测试合成占位号（连续 0 或 1234/5678 序列，非真实号码）';

/** 把占位号分段拼接，避免白名单表自身源码出现连续 11 位数字而触发自身规则 */
const placeholderPhone = (head, tail) => head + tail;

/** 精确到字面量的合成手机号白名单；不在此表内的任何 1[3-9]xxxxxxxxx 都会被拦截 */
export const ALLOWED_PLACEHOLDER_PHONES = new Map([
  [placeholderPhone('137', '00000001'), FIXTURE_PHONE_REASON],
  [placeholderPhone('137', '00005678'), FIXTURE_PHONE_REASON],
  [placeholderPhone('138', '00000000'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000001'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000002'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000003'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000004'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000005'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000006'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000007'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000008'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000009'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000011'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000012'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000013'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000014'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00000099'), DEMO_PHONE_REASON],
  [placeholderPhone('138', '00001234'), FIXTURE_PHONE_REASON],
  [placeholderPhone('138', '00138000'), FIXTURE_PHONE_REASON],
  [placeholderPhone('138', '12345678'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00000000'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00000002'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00000003'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00000099'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00001122'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00001234'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00005678'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00007777'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00008888'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00009999'), FIXTURE_PHONE_REASON],
  [placeholderPhone('139', '00139000'), FIXTURE_PHONE_REASON]
]);

/** 合成 Bearer token 白名单（逐条原因，仅测试目录生效） */
export const ALLOWED_TEST_BEARERS = new Map([
  ['abcdef1234567890', 'advisor 脱敏测试用假 token'],
  ['dir-token', 'tv-upstream 测试假总监 token'],
  ['mgr-token', 'tv-upstream 测试假经理 token'],
  ['report-token', 'report-upstream 测试假令牌'],
  ['synthetic-director', 'performance 测试假总监令牌'],
  ['synthetic-director-jwt', 'tasks 测试假总监令牌'],
  ['synthetic-director-only-jwt', 'manager-reports 测试假总监令牌'],
  ['synthetic-manager', 'performance 测试假经理令牌'],
  ['synthetic-manager-jwt', 'tasks 测试假经理令牌'],
  ['token_synthetic_123456', '同步脚本单测假 Bearer 令牌']
]);

/** 公开前端客户端 key 白名单：仅限指定文件与前缀，原因必须写明 */
export const PUBLIC_CLIENT_KEY_ALLOWLIST = Object.freeze([
  { file: 'cloud.js', prefix: 'sb_publishable_', reason: 'Supabase 公开前端 publishable key（RLS 保护，设计为浏览器端可见）' }
]);

/** 规则正则均以不会匹配自身源码的写法定义（如中文方案名用 \u 转义、前缀长度限制） */
export const RULES = Object.freeze([
  { id: 'phone', regex: /(?<![\d.])1[3-9]\d{9}(?!\d)/g },
  { id: 'private_key', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g },
  { id: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g },
  { id: 'bearer', regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/g },
  { id: 'secret_prefix', regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|wbpk_[A-Za-z0-9_]{8,}|sbp_[A-Za-z0-9]{16,}|sb_secret_[A-Za-z0-9_-]{8,}|sb_publishable_[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abp]-[A-Za-z0-9-]{10,})\b/g },
  { id: 'local_user_path', regex: /\/Users\/(?!<)[A-Za-z0-9_.-]+/g },
  { id: 'internal_locator', regex: /hermes\/(?:deliverables|docs)|\.orca\/bots\/hermes\/deliverables|\/Volumes\/[A-Za-z0-9._-]+\/backups\/|workspaces\/booby-drafts\/|\u5706\u684c\u4f1a\u65b9\u6848|\u8425\u9500\u589e\u957f\u4e2d\u5fc3-\u9a8c\u8bc1\u4e0e\u63a5\u5165\u65b9\u6848/g },
  { id: 'wecom_docid', regex: /\bs3_[A-Za-z0-9_-]{20,}\b|(?:DOC_?ID|doc_?id)\s*[:=]\s*['"][A-Za-z0-9_-]{28,}['"]/gi }
]);

const BINARY_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|ico|mp3|mp4|webm|wav|woff2?|ttf|otf|zip|gz|tgz|pdf|wasm)$/i;

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * 公开 GitHub 命名空间仅在「仓库 URL」或「分支/命名空间引用（<handle>/<branch>）」上下文放行；
 * 不做全文任意子串掩码，裸写或嵌入其他单词的手柄数字前缀仍按手机号拦截。
 */
function isAllowedPublicHandleContext(text, index) {
  for (const handle of PUBLIC_GITHUB_HANDLES) {
    if (!text.startsWith(handle, index)) continue;
    const before = text.slice(Math.max(0, index - 80), index);
    // 1) 完整仓库 URL：https?://(www.)?github.com/<handle>，要求严格域名边界（前面不能是其他域名字符）
    if (/(?:^|[^A-Za-z0-9._-])https?:\/\/(?:www\.)?github\.com\/$/.test(before)) return true;
    // 2) 起始/空白/引号/括号后的裸域名 github.com/<handle>，不接受 notgithub.com 等伪装后缀
    if (/(?:^|[\s`'"(])github\.com\/$/.test(before)) return true;
    // 3) 明确分支/命名空间引用：边界前（排除 / . - 字母数字）+ <handle>/<branch>
    const boundaryBefore = index === 0 || !/[A-Za-z0-9._/-]/.test(text[index - 1]);
    const after = text.slice(index + handle.length, index + handle.length + 100);
    if (boundaryBefore && /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*/.test(after)) return true;
  }
  return false;
}

function isAllowedMatch(ruleId, file, match, capturedToken) {
  if (ruleId === 'phone') {
    return SYNTHETIC_PHONE_FILES.test(file) && ALLOWED_PLACEHOLDER_PHONES.has(match);
  }
  if (ruleId === 'bearer') {
    return SYNTHETIC_TEST_FILES.test(file) && ALLOWED_TEST_BEARERS.has(capturedToken);
  }
  if (ruleId === 'secret_prefix') {
    return PUBLIC_CLIENT_KEY_ALLOWLIST.some((entry) => entry.file === file && match.startsWith(entry.prefix));
  }
  return false;
}

/** 扫描单段文本，返回命中列表（不读写磁盘，便于单测注入反例） */
export function scanText(file, text) {
  if (typeof text !== 'string' || !text) return [];
  const findings = [];
  for (const rule of RULES) {
    rule.regex.lastIndex = 0;
    let match;
    while ((match = rule.regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        rule.regex.lastIndex += 1;
        continue;
      }
      const raw = text.slice(match.index, match.index + match[0].length);
      if (rule.id === 'phone' && isAllowedPublicHandleContext(text, match.index)) continue;
      const captured = rule.id === 'bearer' ? match[1] : '';
      if (isAllowedMatch(rule.id, file, raw, captured)) continue;
      // 只记录可安全输出的元数据：规则名、文件、行号、遮盖长度；不保存原值或邻近上下文
      findings.push({
        rule: rule.id,
        file,
        line: lineOf(text, match.index),
        redactedLength: raw.length
      });
    }
  }
  return findings;
}

export function listRepositoryFiles(root) {
  const output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    maxBuffer: 128 * 1024 * 1024,
    encoding: 'utf8'
  });
  return [...new Set(output.split('\0').filter(Boolean))].sort();
}

export function isTextFile(root, file) {
  if (BINARY_EXTENSIONS.test(file)) return false;
  try {
    const info = statSync(join(root, file));
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return false;
    const sample = readFileSync(join(root, file)).subarray(0, 8192);
    return !sample.includes(0);
  } catch {
    return false;
  }
}

/** 扫描整个仓库（默认当前仓库根目录）；返回 { files, findings } */
export function scanRepository({ root = process.cwd() } = {}) {
  const absoluteRoot = resolve(root);
  const files = listRepositoryFiles(absoluteRoot);
  const findings = [];
  let scanned = 0;
  for (const file of files) {
    if (!isTextFile(absoluteRoot, file)) continue;
    scanned += 1;
    let text = '';
    try {
      text = readFileSync(join(absoluteRoot, file), 'utf8');
    } catch {
      continue;
    }
    findings.push(...scanText(file, text));
  }
  return { root: absoluteRoot, files, scanned, findings };
}

/** 脱敏输出：只含规则名、仓内相对路径、行号与遮盖长度，绝不输出匹配原值或上下文 */
export function formatFinding(finding) {
  return `[${finding.rule}] ${finding.file}:${finding.line} <redacted len=${finding.redactedLength}>`;
}

function main() {
  const rootFlag = process.argv.indexOf('--root');
  const root = rootFlag >= 0 && process.argv[rootFlag + 1] ? process.argv[rootFlag + 1] : process.cwd();
  const result = scanRepository({ root });
  if (result.findings.length) {
    console.error(`PUBLIC_LEAK_SCAN_FAILED scanned=${result.scanned} findings=${result.findings.length}`);
    for (const finding of result.findings) console.error(formatFinding(finding));
    process.exitCode = 1;
    return;
  }
  console.log(`PUBLIC_LEAK_SCAN_OK scanned=${result.scanned} findings=0`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
