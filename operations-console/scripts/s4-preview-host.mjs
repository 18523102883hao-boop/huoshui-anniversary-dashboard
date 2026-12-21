#!/usr/bin/env node
/**
 * S4 隔离预览常驻托管进程（仅本机 + 私网接口，合成数据，不连接线上）：
 * - 在同一端口启动隔离经营后端（memory store + 合成夹具 + 参谋 Mock）与 Sales 28 本机 Pull Worker；
 * - 任一子进程退出自动重启（600ms 退避），并记录日志与 PID；
 * - 绝不触碰 45894（S4 静态原型）等既有预览端口、生产配置、线上数据库或 Orca 自动化。
 *
 * 启动（脱离终端）：
 *   S4_BIND_HOSTS=100.100.1.1,192.168.68.213,192.168.8.42,127.0.0.1 \
 *     nohup node scripts/s4-preview-host.mjs 45896 >/tmp/s4-preview-45896-host.log 2>&1 &
 * 停止：kill $(cat /tmp/s4-preview-45896/host.pid) 或按日志 PID 结束子进程。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = Number(process.argv[2] || process.env.S4_PREVIEW_PORT || 45896);
const logDir = process.env.S4_LOG_DIR || `/tmp/s4-preview-${port}`;
const hosts = process.env.S4_BIND_HOSTS || '100.100.1.1,192.168.68.213,192.168.8.42,127.0.0.1';
const secret = process.env.ADVISOR_BRIDGE_HMAC_SECRET || 'local-mock-advisor-bridge-hmac-v1';
const node = process.execPath;
mkdirSync(logDir, { recursive: true });
const hostLog = join(logDir, 'host.log');
const logLine = (obj) => appendFileSync(hostLog, `${new Date().toISOString()} ${JSON.stringify(obj)}\n`);

let stopping = false;
const children = new Map();

function launch(name, args, extraEnv, logFile) {
  const out = openSync(join(logDir, logFile), 'a');
  const child = spawn(node, args, {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', out, out],
    detached: false
  });
  children.set(name, child);
  logLine({ event: 'child.start', name, pid: child.pid });
  child.on('exit', (code, signal) => {
    logLine({ event: 'child.exit', name, code, signal, stopping });
    if (children.get(name) === child) children.delete(name);
    if (!stopping) setTimeout(() => startChild(name), 600);
  });
  child.on('error', (error) => logLine({ event: 'child.error', name, code: error?.code || 'ERROR' }));
}

function startChild(name) {
  if (stopping) return;
  if (name === 'server') {
    launch('server', ['scripts/mock-server.mjs', String(port)], { S4_BIND_HOSTS: hosts }, 'server.log');
  } else if (name === 'bridge') {
    launch('bridge', [
      'scripts/advisor-bridge.mjs',
      '--base', `http://127.0.0.1:${port}/assessment`,
      '--secret', secret,
      '--interval', '350',
      '--worker-id', `local-preview-${port}`
    ], {}, 'bridge.log');
  }
}

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  logLine({ event: 'host.stop', signal });
  for (const child of children.values()) {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  setTimeout(() => process.exit(0), 300);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
writeFileSync(join(logDir, 'host.pid'), String(process.pid));
logLine({ event: 'host.start', pid: process.pid, port, hosts });
startChild('server');
setTimeout(() => startChild('bridge'), 1500);
