import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALLOWED_PLACEHOLDER_PHONES, ALLOWED_TEST_BEARERS, PUBLIC_CLIENT_KEY_ALLOWLIST,
  PUBLIC_GITHUB_HANDLES, SYNTHETIC_PHONE_FILES, scanRepository, scanText
} from '../../scripts/p1/public-leak-scan.mjs';
import { ROOT } from './helpers.mjs';

/**
 * 交付项 3 回归：PUBLIC 仓防泄露扫描器自检 + 清理治理（历史 .bak-* 不再入库）。
 * 反例字符串在运行时拼接，避免本测试文件自身触发扫描规则。
 */

const joinParts = (...parts) => parts.join('');
const FAKE_PHONE = joinParts('1', '39', '1234', '5678');
const FAKE_JWT = [joinParts('eyJ', 'hbGciOiJIUzI1NiJ9'), joinParts('eyJ', '1aWQiOiJ4In0'), 'c2lnbmF0dXJl'].join('.');
const FAKE_PEM = joinParts('-----BEGIN ', 'PRIVATE KEY-----');
const FAKE_SK = joinParts('sk-', 'A'.repeat(24));
const FAKE_WBPK = joinParts('wbpk_', 'B'.repeat(20));
const FAKE_SBP = joinParts('sbp_', 'C'.repeat(20));
const FAKE_GHP = joinParts('ghp_', 'D'.repeat(24));
const FAKE_SB_SECRET = joinParts('sb_secret_', 'E'.repeat(12));
const FAKE_SB_PUBLISHABLE = joinParts('sb_publishable_', 'F'.repeat(16));
const FAKE_LOCAL_PATH = joinParts('/Us', 'ers/alice/project/app.js');
const FAKE_INTERNAL_DOC = joinParts('~/.orca/bots/', 'hermes/', 'deliverables/plan.md');
const FAKE_BACKUP_VOLUME = joinParts('/Volumes/', 'ARCHIVE/backups/glossary.md');

test('扫描器能拦截四类泄露：手机号、密钥/私钥/JWT/Bearer、本机用户路径、内部文档定位符', () => {
  const cases = [
    ['phone', `const phone = '${FAKE_PHONE}';`],
    ['phone', `电话：${FAKE_PHONE} 待核`],
    ['private_key', FAKE_PEM],
    ['jwt', FAKE_JWT],
    ['bearer', `Authorization: Bearer ${'Z'.repeat(24)}`],
    ['secret_prefix', `const key = '${FAKE_SK}';`],
    ['secret_prefix', `const key = '${FAKE_WBPK}';`],
    ['secret_prefix', `const key = '${FAKE_SBP}';`],
    ['secret_prefix', `const key = '${FAKE_GHP}';`],
    ['secret_prefix', `const key = '${FAKE_SB_SECRET}';`],
    ['local_user_path', `const p = '${FAKE_LOCAL_PATH}';`],
    ['internal_locator', `参考 ${FAKE_INTERNAL_DOC}`],
    ['internal_locator', `归档 ${FAKE_BACKUP_VOLUME}`]
  ];
  for (const [rule, text] of cases) {
    const findings = scanText('operations-console/src/example.mjs', text);
    assert.ok(findings.some((f) => f.rule === rule), `规则 ${rule} 必须拦截: ${text}`);
  }
});

test('白名单极窄且注明原因：仅放行精确合成占位符 + 窄路径，不误伤也不放水', () => {
  // 每条白名单都必须写明原因
  for (const [value, reason] of ALLOWED_PLACEHOLDER_PHONES) assert.ok(reason && reason.length >= 6, `合成手机号白名单缺原因: ${value}`);
  for (const [value, reason] of ALLOWED_TEST_BEARERS) assert.ok(reason && reason.length >= 6, `Bearer 白名单缺原因: ${value}`);
  for (const entry of PUBLIC_CLIENT_KEY_ALLOWLIST) assert.ok(entry.reason && entry.reason.length >= 6, '公开前端 key 白名单缺原因');
  assert.ok(PUBLIC_GITHUB_HANDLES.every((handle) => /^[A-Za-z0-9-]+$/.test(handle)), '公开 GitHub 命名空间白名单必须是精确手柄');

  // 合成占位手机号：测试/夹具路径放行，生产前端路径拦截；不在白名单的手机号即使测试路径也拦截
  assert.deepEqual(scanText('operations-console/test/example.test.mjs', "phone: '13800000004'"), []);
  assert.equal(SYNTHETIC_PHONE_FILES.test('operations-console/web/src/pages/HomePage.tsx'), false);
  assert.equal(scanText('operations-console/web/src/pages/HomePage.tsx', "phone: '13800000004'").length, 1, '生产前端不得出现占位手机号');
  assert.equal(scanText('operations-console/test/example.test.mjs', `phone: '${FAKE_PHONE}'`).length, 1, '未列入白名单的真实格式手机号必须拦截');

  // Bearer：测试假 token 放行，源码/文档出现同样内容拦截
  assert.deepEqual(scanText('operations-console/test/example.test.mjs', "auth: 'Bearer report-token'"), []);
  assert.equal(scanText('operations-console/src/example.mjs', "auth: 'Bearer report-token'").length, 1, '生产源码不得出现 Bearer 字面量');

  // 公开前端 publishable key 仅允许 cloud.js；换到其他文件即拦截；旧 wbpk_ 前缀一律拦截
  assert.deepEqual(scanText('cloud.js', `const key = '${FAKE_SB_PUBLISHABLE}';`), []);
  assert.equal(scanText('cloud.js.bak', `const key = '${FAKE_SB_PUBLISHABLE}';`).length, 1, '公开 key 白名单只对 cloud.js 本身生效');
  assert.equal(scanText('cloud.js', `const key = '${FAKE_WBPK}';`).length, 1, '旧 wbpk_ 前缀不在白名单');

  // 公开 GitHub 命名空间只掩码精确手柄，不放过独立手机号
  const handle = PUBLIC_GITHUB_HANDLES[0];
  const handleDigits = handle.replace(/\D.*$/, '');
  assert.deepEqual(scanText('README.md', `https://github.com/${handle}/repo`), []);
  assert.equal(scanText('README.md', `联系 ${handleDigits} 或 github.com/${handle}/repo`).length, 1, '独立出现的手柄数字前缀仍按手机号拦截');

  // 占位写法 /Users/<name>/ 不触发本机路径规则
  assert.deepEqual(scanText('AGENTS.md', '禁止写入 /Users/<name>/ 路径'), []);
});

test('当前仓库扫描零命中：git 跟踪与待入库文本文件不含泄露项', () => {
  const result = scanRepository({ root: ROOT });
  assert.ok(result.scanned > 100, '必须扫描到仓库文本文件');
  assert.deepEqual(
    result.findings,
    [],
    `PUBLIC 仓扫描命中:\n${result.findings.map((f) => `[${f.rule}] ${f.file}:${f.line} ${f.match}`).join('\n')}`
  );
});

test('历史 .bak-* 清理治理：根目录无备份残留、入库清单无 .bak-*、.gitignore 拦截再次入库', () => {
  const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\*\.bak-\*$/m, '.gitignore 必须拦截 *.bak-*');
  assert.match(gitignore, /^\*\.bak$/m, '.gitignore 必须拦截 *.bak');
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  const trackedRootBaks = tracked.filter((file) => !file.includes('/') && /\.bak($|-)/.test(file));
  assert.deepEqual(trackedRootBaks, [], `根目录仍有入库的 .bak 文件: ${trackedRootBaks.join(', ')}`);
  for (const name of ['index.html.bak-1810', 'admin.html.bak-1247', 'report.html.bak-1207', 'cloud.js.bak', 'cloud.js.bak-1756']) {
    assert.equal(existsSync(join(ROOT, name)), false, `已清理的历史备份不应留在工作区: ${name}`);
  }
});
