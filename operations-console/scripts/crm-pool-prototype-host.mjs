#!/usr/bin/env node
/**
 * 模块 4 · 企微员工公海原型只读静态托管（仅本机回环 + 私网地址，合成数据，零后端、零外呼、不连生产）。
 * 启动：nohup node scripts/crm-pool-prototype-host.mjs 45961 > "$TMPDIR/crm-pool-prototype-45961.log" 2>&1 &
 * 停止：kill $(cat "$TMPDIR/crm-pool-prototype-45961.pid")
 * 可选环境变量：CRM_PROTO_BIND_HOSTS=127.0.0.1,100.100.1.1,...；CRM_PROTO_PID_DIR 指定 PID 文件目录（默认系统临时目录）
 */
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = normalize(fileURLToPath(new URL('../docs/crm-pool/prototype', import.meta.url)));
const port = Number(process.argv[2] || process.env.CRM_PROTO_PORT || 45961);
const hosts = String(process.env.CRM_PROTO_BIND_HOSTS || '127.0.0.1,100.100.1.1,192.168.68.213,192.168.8.42')
  .split(',').map((item) => item.trim()).filter(Boolean);
const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png'
});
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function handler(request, response) {
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
      return response.end('Method Not Allowed');
    }
    const url = new URL(request.url || '/', 'http://localhost');
    if (url.pathname === '/healthz') {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end(JSON.stringify({ ok: true, service: 'crm-pool-prototype', data: 'synthetic', backend: 'none' }));
    }
    const relative = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = normalize(join(root, relative));
    if (!file.startsWith(root + '/')) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      return response.end('Not found');
    }
    const body = await readFile(file);
    response.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': CSP
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end('Not found');
  }
}

const listening = [];
for (const host of hosts) {
  const server = createServer(handler);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    listening.push(server);
    console.log(JSON.stringify({ event: 'prototype.listening', host, port }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'prototype.bind_failed', host, port, code: error?.code || 'ERROR' }));
  }
}
if (!listening.length) process.exit(1);
const pidDir = process.env.CRM_PROTO_PID_DIR || tmpdir();
await writeFile(join(pidDir, `crm-pool-prototype-${port}.pid`), `${process.pid}\n`);
console.log(JSON.stringify({ event: 'prototype.ready', port, hosts: listening.length, pid: process.pid }));
