import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ROOT } from './helpers.mjs';

/**
 * BLOCKER 1 回归：launchd plist 安装器必须用 Python plistlib 渲染 __HOME__ 占位，
 * 经 plutil -lint + plistlib 读回校验后备份并原子替换；失败时旧配置保持完好；
 * --load-launchd 只能在替换成功后执行。
 */

const INSTALLER = join(ROOT, 'operations-console/deploy/s4-prod/install-local-runtime.sh');
const TEMPLATE = join(ROOT, 'operations-console/deploy/s4-prod/launchd/com.hao.sales28-advisor-bridge.plist');
const PLIST_NAME = 'com.hao.sales28-advisor-bridge.plist';
const OLD_SENTINEL = 'OLD-TARGET-PLIST-SENTINEL';

function writeDummy(root, rel, content = '// synthetic fixture\n') {
  const target = join(root, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function makeFixture({ template = null, home = null, existingTarget = null } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'p1-launchd-'));
  const pkg = join(base, 'pkg');
  mkdirSync(pkg, { recursive: true });
  cpSync(INSTALLER, join(pkg, 'install-local-runtime.sh'));
  mkdirSync(join(pkg, 'launchd'), { recursive: true });
  writeFileSync(join(pkg, 'launchd', PLIST_NAME), template ?? readFileSync(TEMPLATE, 'utf8'));
  for (const rel of [
    'local/sales28-advisor/scripts/advisor-bridge.mjs',
    'local/sales28-advisor/scripts/advisor-orca-responder.mjs',
    'local/sales28-advisor/src/advisor-core.mjs',
    'local/sales28-advisor/src/store-utils.mjs',
    'local/run-local-advisor-bridge.sh',
    'local/huoshui-sync/build_sales28_daily_facts.py',
    'local/huoshui-sync/sync_manager_reports.py',
    'local/huoshui-sync/run_sales28_refresh.py',
    'local/huoshui-sync/run_sales28_refresh_and_ingest.py',
    'local/huoshui-sync/sync_workload.py',
    'local/huoshui-sync/sync_deals.py'
  ]) writeDummy(pkg, rel);
  const actualHome = home ?? join(base, 'home');
  if (existingTarget !== null) {
    mkdirSync(join(actualHome, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(actualHome, 'Library', 'LaunchAgents', PLIST_NAME), existingTarget);
  }
  return {
    base,
    pkg,
    home: actualHome,
    plistDst: join(actualHome, 'Library', 'LaunchAgents', PLIST_NAME),
    launchDir: join(actualHome, 'Library', 'LaunchAgents')
  };
}

function runInstaller(fixture, { args = [], extraEnv = {} } = {}) {
  return spawnSync('/bin/bash', [join(fixture.pkg, 'install-local-runtime.sh'), ...args], {
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: fixture.home,
      LANG: 'en_US.UTF-8',
      ...extraEnv
    },
    encoding: 'utf8',
    timeout: 20000
  });
}

function readPlist(file) {
  const result = spawnSync('python3', [
    '-c',
    'import json, plistlib, sys\nwith open(sys.argv[1], "rb") as fh:\n    print(json.dumps(plistlib.load(fh), ensure_ascii=False))',
    file
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, `plistlib 读回失败: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('plistlib 渲染：普通路径/空格/&/多级斜杠/XML 特殊字符下三个路径 100% 精确且无占位残留', () => {
  const base = mkdtempSync(join(tmpdir(), 'p1-launchd-homes-'));
  const cases = [
    ['普通路径', join(base, 'home-normal')],
    ['含空格', join(base, 'Home With Spaces')],
    ['含 &', join(base, 'A&B-Home')],
    ['含 < 与 & 的 XML 特殊字符', join(base, 'H<o&me XML')],
    ['多级 / 分隔路径', join(base, 'nested', 'deep', 'dir', 'Home')]
  ];
  for (const [label, home] of cases) {
    const fixture = makeFixture({ home });
    const result = runInstaller(fixture);
    assert.equal(result.status, 0, `${label} 安装失败: ${result.stderr}`);
    assert.match(result.stdout, /LOCAL_RUNTIME_INSTALL_OK/);
    assert.equal(existsSync(fixture.plistDst), true, `${label} 目标 plist 未生成`);

    const parsed = readPlist(fixture.plistDst);
    const expectedBridge = `${home}/.local/share/sales28-advisor/run-local-advisor-bridge.sh`;
    const expectedLog = `${home}/Library/Logs/sales28-advisor-bridge.log`;
    assert.equal(parsed.Label, 'com.hao.sales28-advisor-bridge', label);
    assert.deepEqual(parsed.ProgramArguments, ['/bin/bash', expectedBridge], `${label}: ProgramArguments 必须精确等于预期`);
    assert.equal(parsed.StandardOutPath, expectedLog, `${label}: StandardOutPath 必须精确等于预期`);
    assert.equal(parsed.StandardErrorPath, expectedLog, `${label}: StandardErrorPath 必须精确等于预期`);
    assert.equal(JSON.stringify(parsed).includes('__HOME__'), false, `${label}: 不得残留 __HOME__ 占位`);
    assert.equal(existsSync(expectedBridge), true, `${label}: 渲染后的程序文件必须真实存在`);

    const raw = readFileSync(fixture.plistDst, 'utf8');
    assert.match(raw, /^<\?xml/, `${label}: 输出必须是合法 XML plist`);
    if (home.includes('<')) assert.match(raw, /&lt;/, `${label}: < 必须经 XML 转义`);
    if (home.includes('&')) assert.match(raw, /&amp;/, `${label}: & 必须经 XML 转义`);
    const entries = readdirSync(fixture.launchDir);
    assert.deepEqual(entries, [PLIST_NAME], `${label}: 同级目录只应保留目标 plist（无临时文件残留）`);
  }
});

test('替换前先备份旧 plist，原子替换后旧备份保留且新配置生效', () => {
  const oldPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${OLD_SENTINEL}</string></dict></plist>\n`;
  const fixture = makeFixture({ existingTarget: oldPlist });
  const result = runInstaller(fixture);
  assert.equal(result.status, 0, result.stderr);
  const entries = readdirSync(fixture.launchDir).sort();
  const backups = entries.filter((name) => name.startsWith(`${PLIST_NAME}.prev-`));
  assert.equal(backups.length, 1, `应生成一个同级非 .plist 备份: ${entries.join(', ')}`);
  assert.equal(backups[0].endsWith('.plist'), false, '备份文件名不得以 .plist 结尾（避免被 launchd 扫描）');
  assert.equal(readFileSync(join(fixture.launchDir, backups[0]), 'utf8'), oldPlist, '备份内容必须与旧 plist 完全一致');
  const parsed = readPlist(fixture.plistDst);
  assert.equal(parsed.StandardOutPath, `${fixture.home}/Library/Logs/sales28-advisor-bridge.log`);
});

test('渲染/校验失败时保留旧 plist 原样且不残留临时文件', () => {
  const oldPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${OLD_SENTINEL}</string></dict></plist>\n`;
  const validTemplate = readFileSync(TEMPLATE, 'utf8');

  const mismatchTemplate = validTemplate.replace(
    '__HOME__/Library/Logs/sales28-advisor-bridge.log',
    '/tmp/fixed-log-path.log'
  );
  assert.notEqual(mismatchTemplate, validTemplate, '反例模板必须成功替换一处日志路径');

  for (const [label, template, expectedError] of [
    ['路径校验不匹配', mismatchTemplate, /读回校验失败/],
    ['模板 XML 损坏', '<<< not a valid plist >>>', /渲染 launchd plist 失败/]
  ]) {
    const fixture = makeFixture({ template, existingTarget: oldPlist });
    const result = runInstaller(fixture);
    assert.notEqual(result.status, 0, `${label}: 必须非零退出`);
    assert.match(result.stderr, expectedError, `${label}: 应输出明确错误`);
    assert.equal(readFileSync(fixture.plistDst, 'utf8'), oldPlist, `${label}: 旧 plist 必须保持完好`);
    const entries = readdirSync(fixture.launchDir);
    assert.deepEqual(entries, [PLIST_NAME], `${label}: 失败后不得残留临时文件或备份（实际: ${entries.join(', ')}）`);
  }
});

test('--load-launchd 只在替换成功后执行；替换失败时绝不触碰 launchctl', () => {
  const validTemplate = readFileSync(TEMPLATE, 'utf8');
  const mismatchTemplate = validTemplate.replace(
    '__HOME__/Library/Logs/sales28-advisor-bridge.log',
    '/tmp/fixed-log-path.log'
  );
  const makeFakeLaunchctl = (root) => {
    const bin = join(root, 'fakebin');
    mkdirSync(bin, { recursive: true });
    const script = join(bin, 'launchctl');
    writeFileSync(script, [
      '#!/bin/sh',
      'echo "$@" >> "$LAUNCHCTL_LOG"',
      'if [ "$1" = "bootstrap" ]; then cat "$3" >> "$LAUNCHCTL_LOG"; fi',
      'exit 0',
      ''
    ].join('\n'));
    chmodSync(script, 0o755);
    return bin;
  };
  const writeAdvisorEnv = (home) => {
    const envDir = join(home, '.config', 'sales28-advisor');
    mkdirSync(envDir, { recursive: true });
    writeFileSync(join(envDir, 'advisor.env'), [
      'ADVISOR_BRIDGE_BASE=https://example.invalid/assessment',
      `ADVISOR_BRIDGE_HMAC_SECRET=${'s'.repeat(48)}`,
      ''
    ].join('\n'));
  };

  // 失败场景：即使 advisor.env 齐全，plist 未通过校验也不得调用 launchctl
  const failed = makeFixture({ template: mismatchTemplate, existingTarget: '<plist/>' });
  writeAdvisorEnv(failed.home);
  const fakeBin1 = makeFakeLaunchctl(failed.base);
  const failedLog = join(failed.base, 'launchctl-failed.log');
  const failedRun = runInstaller(failed, {
    args: ['--load-launchd'],
    extraEnv: { PATH: `${fakeBin1}:${process.env.PATH || '/usr/bin:/bin'}`, LAUNCHCTL_LOG: failedLog }
  });
  assert.notEqual(failedRun.status, 0);
  assert.equal(existsSync(failedLog), false, '替换失败前不得调用 launchctl');

  // 成功场景：bootstrap 执行时目标 plist 已是替换后的新内容
  const ok = makeFixture();
  writeAdvisorEnv(ok.home);
  const fakeBin2 = makeFakeLaunchctl(ok.base);
  const okLog = join(ok.base, 'launchctl-ok.log');
  const okRun = runInstaller(ok, {
    args: ['--load-launchd'],
    extraEnv: { PATH: `${fakeBin2}:${process.env.PATH || '/usr/bin:/bin'}`, LAUNCHCTL_LOG: okLog }
  });
  assert.equal(okRun.status, 0, okRun.stderr);
  const calls = readFileSync(okLog, 'utf8');
  assert.match(calls, /bootout gui\/\d+\/com\.hao\.sales28-advisor-bridge/);
  assert.match(calls, /bootstrap gui\/\d+ /);
  assert.ok(calls.includes(`${ok.home}/Library/Logs/sales28-advisor-bridge.log`), 'bootstrap 时读取到的 plist 必须已是替换后的新内容');
  assert.equal(calls.includes('__HOME__'), false, '替换后不得再出现 __HOME__ 占位');
});

function findHostTool(name) {
  for (const dir of (process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':')) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 构造受限 PATH：只含安装器必需的常用工具 + launchctl 桩；plutil 可选真实/失败/缺失 */
function makeRestrictedBin(base, { plutil = null } = {}) {
  const bin = join(base, 'restricted-bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['python3', 'mktemp', 'mkdir', 'cp', 'chmod', 'rm', 'date', 'dirname', 'grep', 'id']) {
    const target = findHostTool(name);
    assert.ok(target, `本机缺少测试所需工具: ${name}`);
    symlinkSync(target, join(bin, name));
  }
  const launchctl = join(bin, 'launchctl');
  writeFileSync(launchctl, '#!/bin/sh\necho "$@" >> "$LAUNCHCTL_LOG"\nexit 0\n');
  chmodSync(launchctl, 0o755);
  if (plutil === 'failing') {
    const fake = join(bin, 'plutil');
    writeFileSync(fake, '#!/bin/sh\nexit 1\n');
    chmodSync(fake, 0o755);
  } else if (plutil === 'real') {
    const target = findHostTool('plutil');
    assert.ok(target, '本机缺少 plutil');
    symlinkSync(target, join(bin, 'plutil'));
  }
  return bin;
}

function writeAdvisorEnvForTest(home) {
  const envDir = join(home, '.config', 'sales28-advisor');
  mkdirSync(envDir, { recursive: true });
  writeFileSync(join(envDir, 'advisor.env'), [
    'ADVISOR_BRIDGE_BASE=https://example.invalid/assessment',
    `ADVISOR_BRIDGE_HMAC_SECRET=${'s'.repeat(48)}`,
    ''
  ].join('\n'));
}

function assertRejectedWithoutSideEffects(fixture, oldPlist, launchctlLog, expectedError) {
  assert.notEqual(fixture.result.status, 0, '必须非零退出');
  assert.match(fixture.result.stderr, expectedError, '必须输出明确错误');
  const current = readFileSync(fixture.plistDst);
  assert.equal(current.equals(Buffer.from(oldPlist, 'utf8')), true, '旧 plist 必须逐字节保持不变');
  assert.deepEqual(readdirSync(fixture.launchDir), [PLIST_NAME], '不得残留临时文件或备份');
  assert.equal(existsSync(launchctlLog), false, 'launchctl 桩调用次数必须为 0');
}

test('plutil fail-closed：缺可执行 plutil 时中止，旧 plist 逐字节不变、无残留、不调用 launchctl', () => {
  const oldPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${OLD_SENTINEL}</string></dict></plist>\n`;
  const fixture = makeFixture({ existingTarget: oldPlist });
  writeAdvisorEnvForTest(fixture.home);
  const restricted = makeRestrictedBin(fixture.base, { plutil: null });
  const launchctlLog = join(fixture.base, 'launchctl-missing-plutil.log');
  fixture.result = runInstaller(fixture, {
    args: ['--load-launchd'],
    extraEnv: {
      PATH: restricted,
      PLUTIL_BIN: '/nonexistent/plutil',
      LAUNCHCTL_LOG: launchctlLog
    }
  });
  assertRejectedWithoutSideEffects(fixture, oldPlist, launchctlLog, /plutil/);
});

test('plutil fail-closed：plutil -lint 返回非零时中止，旧 plist 逐字节不变、无残留、不调用 launchctl', () => {
  const oldPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${OLD_SENTINEL}</string></dict></plist>\n`;
  const fixture = makeFixture({ existingTarget: oldPlist });
  writeAdvisorEnvForTest(fixture.home);
  const restricted = makeRestrictedBin(fixture.base, { plutil: 'failing' });
  const launchctlLog = join(fixture.base, 'launchctl-failing-plutil.log');
  fixture.result = runInstaller(fixture, {
    args: ['--load-launchd'],
    extraEnv: {
      PATH: restricted,
      LAUNCHCTL_LOG: launchctlLog
    }
  });
  assertRejectedWithoutSideEffects(fixture, oldPlist, launchctlLog, /未通过 plutil -lint 校验/);
});

test('HOME 必须是绝对路径：非绝对 HOME 直接失败，不触碰旧 plist 与 launchctl', () => {
  const oldPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${OLD_SENTINEL}</string></dict></plist>\n`;
  const fixture = makeFixture({ existingTarget: oldPlist });
  const launchctlLog = join(fixture.base, 'launchctl-relative-home.log');
  fixture.result = runInstaller(fixture, {
    args: ['--load-launchd'],
    extraEnv: {
      HOME: 'relative/home',
      LAUNCHCTL_LOG: launchctlLog
    }
  });
  assertRejectedWithoutSideEffects(fixture, oldPlist, launchctlLog, /HOME 必须是以 \/ 开头的绝对路径/);
});
