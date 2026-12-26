#!/usr/bin/env node
/**
 * P1 一键验证（零外网依赖，仅 Node 内置模块 + 本机 git/python）：
 *  1. PUBLIC 仓防泄露扫描（git 跟踪 + 待入库文本文件）
 *  2. 经营中枢构建 web（dist-web）与类型检查
 *  3. 5 类历史事故回归 + 扫描器自检（tests/p1/*.test.mjs，node:test）
 *  4. 经营中枢单测（operations-console npm test）
 *  5. 根目录 Python 单测（tests/、wecom-verify/）
 *  6. 可选 --with-e2e：以隔离 mock-server 跑 Playwright 全量回归
 *
 * 退出码：全部通过 0；任一步骤失败 1。不会 git push、不连接线上、不写生产数据。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { formatFinding, scanRepository } from './p1/public-leak-scan.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const OC = join(ROOT, 'operations-console');
const args = new Set(process.argv.slice(2));
const withE2e = args.has('--with-e2e');

function resolveNpm() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'npm'),
    join(dirname(process.execPath), 'npm-cli.js'),
    'npm'
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === 'npm' || existsSync(candidate)) return candidate;
  }
  return 'npm';
}

const NPM = resolveNpm();

function npmCommand(npmArgs) {
  if (NPM.endsWith('npm-cli.js')) return { cmd: process.execPath, args: [NPM, ...npmArgs] };
  return { cmd: NPM, args: npmArgs };
}

function runCommand(cmd, cmdArgs, { cwd = ROOT, env = process.env } = {}) {
  const result = spawnSync(cmd, cmdArgs, { cwd, env, stdio: 'inherit' });
  if (result.error) {
    console.error(`[verify:p1] 无法执行 ${cmd}: ${result.error.message}`);
    return 127;
  }
  return typeof result.status === 'number' ? result.status : 1;
}

function runNpm(npmArgs, options) {
  const { cmd, args: finalArgs } = npmCommand(npmArgs);
  return runCommand(cmd, finalArgs, options);
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`[verify:p1] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('=== verify:p1 开始（PUBLIC 防泄露 + 5 类历史事故回归 + 构建/单测） ===');

// 1. PUBLIC 仓防泄露扫描
{
  const scan = scanRepository({ root: ROOT });
  if (scan.findings.length === 0) {
    record('PUBLIC 防泄露扫描', true, `scanned=${scan.scanned} findings=0`);
  } else {
    console.error(`PUBLIC_LEAK_SCAN_FAILED scanned=${scan.scanned} findings=${scan.findings.length}`);
    for (const finding of scan.findings) console.error(formatFinding(finding));
    record('PUBLIC 防泄露扫描', false, `findings=${scan.findings.length}`);
  }
}

// 2. 依赖检查 + 构建 + 类型检查
const hasNodeModules = existsSync(join(OC, 'node_modules'));
if (!hasNodeModules) {
  record('依赖检查', false, '缺少 operations-console/node_modules，请先执行：cd operations-console && npm ci');
} else {
  record('依赖检查', true, 'operations-console/node_modules 已就绪');
  record('经营中枢构建 build:web', runNpm(['run', 'build:web'], { cwd: OC }) === 0);
  record('经营中枢类型检查 typecheck', runNpm(['run', 'typecheck'], { cwd: OC }) === 0);
}

// 3. 5 类历史事故回归 + 扫描器自检
{
  const testDir = join(ROOT, 'tests', 'p1');
  const files = existsSync(testDir)
    ? readdirSync(testDir).filter((name) => name.endsWith('.test.mjs')).sort().map((name) => join('tests', 'p1', name))
    : [];
  if (files.length === 0) {
    record('P1 历史事故回归', false, '未找到 tests/p1/*.test.mjs');
  } else {
    const code = runCommand(process.execPath, ['--test', ...files], { cwd: ROOT });
    record(`P1 历史事故回归（${files.length} 个测试文件）`, code === 0, `exit=${code}`);
  }
}

// 4. 经营中枢单测
if (existsSync(join(OC, 'node_modules'))) {
  const code = runNpm(['test'], { cwd: OC });
  record('经营中枢单测 npm test', code === 0, `exit=${code}`);
}

// 5. 根目录 Python 单测
{
  const code = runCommand('python3', ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], { cwd: ROOT });
  record('根目录 Python 单测（tests/）', code === 0, `exit=${code}`);
}
{
  const code = runCommand('python3', ['-m', 'unittest', 'discover', '-s', 'wecom-verify', '-p', 'test_*.py'], { cwd: ROOT });
  record('wecom-verify Python 单测', code === 0, `exit=${code}`);
}

// 6. 可选 E2E
if (withE2e) {
  if (!existsSync(join(OC, 'node_modules'))) {
    record('E2E（Playwright mock-server）', false, '缺少 operations-console/node_modules');
  } else {
    const npx = join(OC, 'node_modules', '.bin', 'playwright');
    const code = runCommand(
      existsSync(npx) ? npx : 'npx',
      existsSync(npx) ? ['test', '--config', 'e2e/playwright.config.ts'] : ['playwright', 'test', '--config', 'e2e/playwright.config.ts'],
      { cwd: OC, env: { ...process.env, E2E_USE_MOCK_SERVER: '1' } }
    );
    record('E2E（Playwright mock-server 全量）', code === 0, `exit=${code}（已知旧红/环境失败见 SKILL.md 分类）`);
  }
}

const failed = results.filter((item) => !item.ok);
console.log('=== verify:p1 汇总 ===');
for (const item of results) console.log(`  ${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.detail ? `  (${item.detail})` : ''}`);
if (failed.length) {
  console.error(`VERIFY_P1_FAILED steps=${results.length} failed=${failed.length}`);
  process.exit(1);
}
console.log(`VERIFY_P1_OK steps=${results.length} failed=0`);
