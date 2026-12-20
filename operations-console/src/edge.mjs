import { readFileSync } from 'node:fs';
import { createServer as httpServer, request } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { routeOwner } from './route-owner.mjs';

const host = '127.0.0.1';
const ports = {
  assessment: Number(process.env.ASSESSMENT_PORT || 4178),
  operations: Number(process.env.OPERATIONS_PORT || 4179)
};
const { EDGE_TLS_KEY, EDGE_TLS_CERT } = process.env;
if (Boolean(EDGE_TLS_KEY) !== Boolean(EDGE_TLS_CERT)) throw new Error('Set both TLS key and certificate');
const tls = EDGE_TLS_KEY && { key: readFileSync(EDGE_TLS_KEY), cert: readFileSync(EDGE_TLS_CERT) };
const hopByHop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];

function endToEnd(headers) {
  const direct = { ...headers };
  for (const name of [...hopByHop, ...String(headers.connection || '').toLowerCase().split(',').map((v) => v.trim())]) {
    delete direct[name];
  }
  return direct;
}

function proxy(incoming, response) {
  if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//')) {
    response.writeHead(400).end();
    return;
  }
  const url = new URL(incoming.url, 'http://localhost');
  const legacy = url.pathname.replace(/^\/console(?=\/|$)/, '/assessment');
  if (legacy !== url.pathname || url.pathname === '/assessment' || url.pathname === '/') {
    const pathname = legacy === '/assessment' || legacy === '/' ? '/assessment/' : legacy;
    response.writeHead(308, { Location: pathname + url.search }).end();
    return;
  }
  const owner = routeOwner(url.pathname);
  if (!owner) {
    response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
    return;
  }

  const headers = endToEnd(incoming.headers);
  delete headers.forwarded;
  delete headers['x-forwarded-host'];
  headers['x-forwarded-for'] = incoming.socket.remoteAddress;
  headers['x-real-ip'] = incoming.socket.remoteAddress;
  headers['x-forwarded-proto'] = incoming.socket.encrypted ? 'https' : 'http';
  const upstream = request({ host, port: ports[owner], path: '/assessment' +
    (url.pathname.replace(/^\/assessment(?=\/|$)/, '') || '/') + url.search, method: incoming.method, headers },
  (result) => {
    response.writeHead(result.statusCode, endToEnd(result.headers));
    result.on('error', () => response.destroy());
    result.pipe(response);
  });
  upstream.setTimeout(65_000, () => upstream.destroy());
  upstream.on('error', () => {
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end();
  });
  response.on('close', () => upstream.destroy());
  incoming.pipe(upstream);
}

const server = tls ? httpsServer(tls, proxy) : httpServer(proxy);
server.listen(Number(process.env.EDGE_PORT || 4180), process.env.EDGE_HOST || host);
