import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT } from './helpers.mjs';

/**
 * 历史事故回归 3：非 Wi-Fi 公网访问护栏。
 * 事故背景：部署到公网后前端/接口把业务地址写死为 127.0.0.1 / localhost / 局域网 IP，导致非 Wi-Fi 网络打不开。
 * 策略：扫描前端源码、运行时静态资源、后端路由/API 代码与构建产物；只放行注明原因的窄白名单
 *      （麦田本机嵌入 127.0.0.1:8787、回环监听/URL 解析基址、库内部占位基址）。
 */

const LOOPBACK_OR_LAN = /(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|169\.254)\.\d{1,3}\.\d{1,3})(?::\d+)?/g;

const TEXT_EXT = /\.(?:mjs|js|ts|tsx|jsx|html|css|json)$/i;
const SKIP_FILES = /(?:node_modules|\/\.release\/|\/test-results\/|\/playwright-report\/)/;

/** 允许出现在具体文件的「回环用途」行（逐条注明原因） */
const LINE_ALLOWLIST = Object.freeze([
  { file: 'operations-console/server.mjs', pattern: /server\.listen\(port, '127\.0\.0\.1'/, reason: '生产 BFF 只监听回环，由 nginx/边缘入口对外' },
  { file: 'operations-console/server.mjs', pattern: /127\.0\.0\.1:1888[13]/, reason: '注释说明本机反向隧道 AI/抖音桥地址，实际地址由环境变量注入' },
  { file: 'operations-console/src/edge.mjs', pattern: /const host = '127\.0\.0\.1'/, reason: '边缘入口默认回环监听，对外由 nginx 终止 TLS' },
  { file: 'operations-console/src/edge.mjs', pattern: /new URL\(incoming\.url, 'http:\/\/localhost'\)/, reason: '仅作 URL 解析占位基址，不发起请求' },
  { file: 'operations-console/src/route-owner.mjs', pattern: /new URL\(request\.url, 'http:\/\/localhost'\)/, reason: '仅作 URL 解析占位基址，不发起请求' },
  { file: 'operations-console/src/http-app.mjs', pattern: /new URL\(request\.url \|\| '\/', 'http:\/\/localhost'\)/, reason: '仅作 URL 解析占位基址，不发起请求' },
  { file: 'operations-console/src/http-app.mjs', pattern: /127\.0\.0\.1:8787/, reason: '仅 /social-media 麦田发布台本机嵌入的 CSP/Permissions-Policy 放行' },
  { file: 'operations-console/src/http-app.mjs', pattern: /127\.0\.0\.1:18883/, reason: '注释说明本机 AI 桥地址，实际地址由环境变量注入' },
  { file: 'operations-console/src/marketing-ai-core.mjs', pattern: /127\.0\.0\.1:18883/, reason: '注释说明本机 AI 桥地址，实际地址由环境变量注入' },
  { file: 'operations-console/src/marketing-ai-core.mjs', pattern: /const LOOPBACK_HOSTS|\[.*'127\.0\.0\.1', '\[::1\]'/, reason: 'AI 桥地址校验：仅允许本机回环桥使用 http' },
  { file: 'operations-console/src/marketing-ai-core.mjs', pattern: /\['127\.0\.0\.1', '\[::1\]'\]\.includes\(url\.hostname\)/, reason: 'AI 桥地址校验：仅允许本机回环桥使用 http' },
  { file: 'operations-console/src/wecom-sso.mjs', pattern: /parsed\.hostname === '127\.0\.0\.1' \|\| parsed\.hostname === 'localhost'/, reason: '企微受信任 Origin 的本机回环白名单（仅校验，不发起业务请求）' },
  { file: 'operations-console/src/douyin-core.mjs', pattern: /127\.0\.0\.1:18881/, reason: '注释说明本机抖音桥地址，实际地址由环境变量注入' },
  { file: 'operations-console/web/vite.config.ts', pattern: /host: '127\.0\.0\.1'|proxy: \{ '\/api': 'http:\/\/127\.0\.0\.1:4178' \}/, reason: '仅本地开发服务器代理，不进入构建产物' },
  { file: 'operations-console/tv/assets/shaders-v4.0.4.bundle.js', pattern: /e!=="localhost"&&e!=="127\.0\.0\.1"/, reason: '第三方压缩库内部的 hostname 判断字符串，不发起业务请求' },
  { file: 'operations-console/web/src/pages/SocialMediaPage.tsx', pattern: /手机端（<= 767px）：不渲染本机 127\.0\.0\.1 iframe/, reason: '注释说明手机端不加载麦田本机 iframe' }
]);

const MARKET_EMBED_ALLOW = Object.freeze([
  { match: '127.0.0.1:8787', reason: '麦田发布台为电脑本机服务，桌面端按设计内嵌 127.0.0.1:8787；手机端不加载' },
  { match: 'http://localhost', reason: 'react-router 库内部相对 URL 解析占位基址，不发起网络请求' }
]);

function listFiles(dir, filter) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const rel = relative(ROOT, full).replace(/\\/g, '/');
    if (SKIP_FILES.test('/' + rel)) continue;
    const info = statSync(full);
    if (info.isDirectory()) out.push(...listFiles(full, filter));
    else if (filter(rel)) out.push(rel);
  }
  return out;
}

function isAllowedLine(file, line) {
  return LINE_ALLOWLIST.some((entry) => entry.file === file && entry.pattern.test(line));
}

const isMarketEmbed = (match) => match === '127.0.0.1:8787' || match === 'http://127.0.0.1:8787';

function isAllowedMatch(file, line, match) {
  if (file.startsWith('operations-console/dist-web/')) {
    return (isMarketEmbed(match) && line.includes('127.0.0.1:8787'))
      || (match === 'http://localhost' && line.includes('`http://localhost`'));
  }
  if (isMarketEmbed(match)) return true; // 麦田本机嵌入（桌面端）
  return isAllowedLine(file, line);
}

export function scanNetworkHardcodes(files) {
  const findings = [];
  for (const file of files) {
    if (!existsSync(join(ROOT, file))) continue;
    const text = readFileSync(join(ROOT, file), 'utf8');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      LOOPBACK_OR_LAN.lastIndex = 0;
      let match;
      while ((match = LOOPBACK_OR_LAN.exec(line)) !== null) {
        if (match[0].length === 0) { LOOPBACK_OR_LAN.lastIndex += 1; continue; }
        if (isAllowedMatch(file, line, match[0])) continue;
        findings.push({ file, line: index + 1, match: match[0], excerpt: line.trim().slice(0, 160) });
      }
    });
  }
  return findings;
}

test('前端源码、TV/报单运行时与根静态页不得硬编码非白名单回环/局域网地址', () => {
  const files = [
    ...listFiles(join(ROOT, 'operations-console', 'web', 'src'), (rel) => TEXT_EXT.test(rel)),
    ...listFiles(join(ROOT, 'operations-console', 'web'), (rel) => /operations-console\/web\/(?:index\.html|vite\.config\.ts)$/.test(rel)),
    ...listFiles(join(ROOT, 'operations-console', 'tv'), (rel) => TEXT_EXT.test(rel)),
    ...listFiles(join(ROOT, 'operations-console', 'report'), (rel) => TEXT_EXT.test(rel)),
    ...['index.html', 'report.html', 'admin.html', 'cloud.js', 'sw.js'].map((name) => `./${name}`).filter((rel) => existsSync(join(ROOT, rel)))
  ];
  const findings = scanNetworkHardcodes(files);
  assert.deepEqual(findings, [], `前端出现未允许的本机/局域网硬编码:\n${findings.map((f) => `${f.file}:${f.line} ${f.match} — ${f.excerpt}`).join('\n')}`);
});

test('后端路由/API 代码只允许注明原因的回环监听、URL 解析基址与本机桥校验', () => {
  const files = [
    'operations-console/server.mjs',
    ...listFiles(join(ROOT, 'operations-console', 'src'), (rel) => rel.endsWith('.mjs'))
  ];
  const findings = scanNetworkHardcodes(files);
  assert.deepEqual(findings, [], `服务端路由/API 出现未允许的本机/局域网硬编码:\n${findings.map((f) => `${f.file}:${f.line} ${f.match} — ${f.excerpt}`).join('\n')}`);
  // 白名单每条都必须写清原因，防止无声扩大
  for (const entry of LINE_ALLOWLIST) assert.ok(entry.reason && entry.reason.length >= 6, '白名单条目必须注明原因');
  for (const entry of MARKET_EMBED_ALLOW) assert.ok(entry.reason && entry.reason.length >= 6, '白名单条目必须注明原因');
});

test('构建产物（dist-web）已生成且不含业务接口/静态资源的本机或局域网硬编码', () => {
  const distDir = join(ROOT, 'operations-console', 'dist-web');
  assert.ok(existsSync(join(distDir, 'index.html')), '未找到 dist-web/index.html，请先运行 npm run build:web');
  const entries = readdirSync(distDir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && TEXT_EXT.test(entry.name))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replace(/\\/g, '/'));
  assert.ok(files.some((file) => /dist-web\/ops-assets\/.*\.js$/.test(file)), '构建产物必须包含 ops-assets JS');
  const findings = scanNetworkHardcodes(files);
  assert.deepEqual(findings, [], `构建产物出现未允许的本机/局域网硬编码:\n${findings.map((f) => `${f.file}:${f.line} ${f.match} — ${f.excerpt}`).join('\n')}`);
});

test('扫描器自检：反例注入（业务接口写死 127.0.0.1:4179 / 局域网 IP）必须被拦截', () => {
  const bad = [
    "fetch('http://127.0.0.1:4179/api/performance/snapshot')",
    "const apiBase = 'http://localhost:4179/assessment/api'",
    "const asset = 'http://192.168.1.20:4179/tv/assets/bgm-0.mp3'",
    "const office = 'http://10.0.0.8:4179/assessment/'",
    "const tail = 'http://100.100.1.1:45896/assessment/'"
  ];
  for (const line of bad) {
    const matches = [...line.matchAll(LOOPBACK_OR_LAN)].map((m) => m[0]);
    assert.ok(matches.length > 0, `反例必须被正则捕获: ${line}`);
    for (const match of matches) {
      assert.equal(isAllowedMatch('operations-console/web/src/lib/api.ts', line, match), false, `反例不得被白名单放行: ${line}`);
    }
  }
  // 白名单内的麦田本机嵌入与 URL 解析基址应放行
  assert.equal(isAllowedMatch('operations-console/web/src/lib/social-link.ts', "const LOOPBACK = 'http://127.0.0.1:8787/'", '127.0.0.1:8787'), true);
  assert.equal(isAllowedMatch('operations-console/src/route-owner.mjs', "const path = new URL(request.url, 'http://localhost').pathname;", 'http://localhost'), true);
});
