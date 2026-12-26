import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALLOWED_PLACEHOLDER_PHONES, ALLOWED_TEST_BEARERS, PUBLIC_CLIENT_KEY_ALLOWLIST,
  PUBLIC_GITHUB_HANDLES, SYNTHETIC_PHONE_FILES, formatFinding, scanRepository, scanText
} from '../../scripts/p1/public-leak-scan.mjs';
import { ROOT } from './helpers.mjs';

/**
 * 交付项 3 回归：PUBLIC 仓防泄露扫描器自检 + 清理治理（历史 .bak-* 不再入库）。
 * 反例字符串在运行时拼接，避免本测试文件自身触发扫描规则；扫描器自身不再有整文件豁免。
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
const FAKE_DOCID_S3 = joinParts('s3_', 'Q'.repeat(30));
const FAKE_DOCID_ASSIGN = joinParts('docid = ', "'", 'r'.repeat(32), "'");
const SCANNER_FILE = 'scripts/p1/public-leak-scan.mjs';
const SCANNER_SOURCE = readFileSync(join(ROOT, SCANNER_FILE), 'utf8');

test('扫描器能拦截泄露：手机号、密钥/私钥/JWT/Bearer、本机用户路径、内部定位符、企微文档定位符', () => {
  const cases = [
    ['phone', `const value = '${FAKE_PHONE}';`],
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
    ['internal_locator', `归档 ${FAKE_BACKUP_VOLUME}`],
    ['wecom_docid', `const DEFAULT_DOCID = '${FAKE_DOCID_S3}'`],
    ['wecom_docid', FAKE_DOCID_ASSIGN],
    ['wecom_docid', `DOC_ID: '${'x'.repeat(30)}'`]
  ];
  for (const [rule, sample] of cases) {
    const findings = scanText('operations-console/src/example.mjs', sample);
    assert.ok(findings.some((f) => f.rule === rule), `规则 ${rule} 必须拦截该样本`);
  }
  // 企微文档定位符规则不误伤：环境变量名引用、合成短测试 ID 不拦截
  assert.deepEqual(scanText('scripts/example.py', "os.environ.get('WECOM_MANAGER_REPORT_DOC_ID', '')"), []);
  assert.deepEqual(scanText('tests/example.test.mjs', "docid='synthetic-doc-id'"), []);
});

test('扫描器无整文件豁免：扫描器源码自身零命中，向扫描器路径注入本机路径/密钥/手机号必须真实命中', () => {
  // 真实扫描器源码必须可以通过自身全量扫描（规则字面量已用不会自触发的等价写法）
  assert.deepEqual(scanText(SCANNER_FILE, SCANNER_SOURCE), [], '扫描器自身源码不得豁免且必须零命中');

  // 向扫描器文件注入合成本机路径与密钥样本 → 必须命中（不再因文件名为扫描器而放行）
  const localInjected = scanText(SCANNER_FILE, `${SCANNER_SOURCE}\nconst p = '${FAKE_LOCAL_PATH}';\n`);
  assert.ok(localInjected.some((f) => f.rule === 'local_user_path' && f.file === SCANNER_FILE), '注入本机路径必须命中');
  const secretInjected = scanText(SCANNER_FILE, `${SCANNER_SOURCE}\nconst k = '${FAKE_SK}';\n`);
  assert.ok(secretInjected.some((f) => f.rule === 'secret_prefix' && f.file === SCANNER_FILE), '注入密钥样本必须命中');
  const docidInjected = scanText(SCANNER_FILE, `${SCANNER_SOURCE}\nDEFAULT_DOCID = '${FAKE_DOCID_S3}'\n`);
  assert.ok(docidInjected.some((f) => f.rule === 'wecom_docid' && f.file === SCANNER_FILE), '注入企微文档定位符必须命中');
  const phoneInjected = scanText(SCANNER_FILE, `${SCANNER_SOURCE}\nconst n = '${FAKE_PHONE}';\n`);
  assert.ok(phoneInjected.some((f) => f.rule === 'phone' && f.file === SCANNER_FILE), '注入非白名单手机号必须命中');
});

test('扫描输出脱敏：finding 与 formatFinding 只含规则名/路径/行号/遮盖长度，绝不回显原值或上下文', () => {
  const secretContext = `保密上文-${FAKE_PHONE}-保密下文`;
  const [finding] = scanText('operations-console/src/example.mjs', secretContext);
  assert.ok(finding, '必须产生命中');
  assert.deepEqual(Object.keys(finding).sort(), ['file', 'line', 'redactedLength', 'rule'].sort(), 'finding 不得携带原值或上下文');
  assert.equal(finding.redactedLength, FAKE_PHONE.length);
  assert.equal('match' in finding, false);
  assert.equal('excerpt' in finding, false);
  const formatted = formatFinding(finding);
  assert.equal(formatted, `[phone] operations-console/src/example.mjs:1 <redacted len=${FAKE_PHONE.length}>`);
  assert.equal(formatted.includes(FAKE_PHONE), false, '格式化输出不得包含匹配原值');
  assert.equal(formatted.includes('保密上文'), false, '格式化输出不得包含邻近明文上下文');
  assert.equal(JSON.stringify(finding).includes(FAKE_PHONE), false);
});

test('CLI 负例：临时仓中向扫描器文件注入本机路径/密钥样本时非零退出且日志遮盖', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'p1-leak-cli-'));
  execFileSync('git', ['init', '-q'], { cwd: fixture });
  mkdirSync(join(fixture, 'scripts', 'p1'), { recursive: true });
  const injectedSource = [
    SCANNER_SOURCE,
    `const PROBE_PATH = '${FAKE_LOCAL_PATH}';`,
    `const PROBE_SECRET = '${FAKE_SK}';`,
    `const PROBE_DOC = '${FAKE_DOCID_S3}';`,
    ''
  ].join('\n');
  writeFileSync(join(fixture, SCANNER_FILE), injectedSource);
  const result = spawnSync(process.execPath, [join(ROOT, SCANNER_FILE), '--root', fixture], { encoding: 'utf8' });
  assert.notEqual(result.status, 0, '注入泄露样本后扫描器必须非零退出');
  assert.match(result.stderr, /PUBLIC_LEAK_SCAN_FAILED/);
  assert.match(result.stderr, /\[local_user_path\] scripts\/p1\/public-leak-scan\.mjs:\d+ <redacted len=\d+>/);
  assert.match(result.stderr, /\[secret_prefix\] scripts\/p1\/public-leak-scan\.mjs:\d+ <redacted len=\d+>/);
  assert.match(result.stderr, /\[wecom_docid\] scripts\/p1\/public-leak-scan\.mjs:\d+ <redacted len=\d+>/);
  assert.equal(result.stderr.includes(FAKE_LOCAL_PATH), false, 'stderr 不得泄露本机路径原值');
  assert.equal(result.stderr.includes(FAKE_SK), false, 'stderr 不得泄露密钥原值');
  assert.equal(result.stderr.includes(FAKE_DOCID_S3), false, 'stderr 不得泄露文档定位符原值');
  assert.equal(result.stdout.includes(FAKE_LOCAL_PATH), false);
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

  // 公开 GitHub 命名空间仅在仓库 URL / 分支命名空间上下文放行，不做任意子串掩码
  const handle = PUBLIC_GITHUB_HANDLES[0];
  const handleDigits = handle.replace(/\D.*$/, '');
  assert.deepEqual(scanText('README.md', `https://github.com/${handle}/repo`), [], '仓库 URL 上下文放行');
  assert.deepEqual(scanText('docs/a.md', `分支 \`${handle}/dragonfish\` 已验证`), [], '分支命名空间引用放行');
  assert.deepEqual(scanText('docs/a.json', `{"branch": "${handle}/pickerel"}`), [], 'JSON 分支引用放行');
  assert.equal(scanText('README.md', `联系 ${handleDigits} 或 github.com/${handle}/repo`).length, 1, '独立出现的手柄数字前缀仍按手机号拦截');
  assert.equal(scanText('README.md', `x${handle}/branch`).length, 1, '嵌入其他单词的手柄子串必须拦截');
  assert.equal(scanText('README.md', `https://notgithub.com/${handle}/repo`).length, 1, '伪装子域 notgithub.com 必须拦截');
  assert.equal(scanText('README.md', `notgithub.com/${handle}/repo`).length, 1, '裸 notgithub.com 必须拦截');
  assert.equal(scanText('README.md', `https://github.com.evil.example/${handle}/repo`).length, 1, 'github.com 前缀伪装域名必须拦截');
  assert.equal(scanText('README.md', `负责人 ${handle} 请查收`).length, 1, '裸写手柄（非 URL/命名空间上下文）必须拦截');

  // 占位写法 /Users/<name>/ 不触发本机路径规则
  assert.deepEqual(scanText('AGENTS.md', '禁止写入 /Users/<name>/ 路径'), []);
});

test('当前仓库扫描零命中：git 跟踪与待入库文本文件不含泄露项', () => {
  const result = scanRepository({ root: ROOT });
  assert.ok(result.scanned > 100, '必须扫描到仓库文本文件');
  assert.deepEqual(
    result.findings.map(formatFinding),
    [],
    `PUBLIC 仓扫描命中:\n${result.findings.map(formatFinding).join('\n')}`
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
