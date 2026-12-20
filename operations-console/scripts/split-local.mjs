import { createServer, request } from 'node:http';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHandler as operationsHandler } from '../src/http-app.mjs';
import { createMemoryStore } from '../test/support/memory-store.mjs';
import { performanceSeed } from '../test/support/performance-seed.mjs';
import { createTasksMock } from '../test/support/tasks-mock.mjs';
import { createReportMock } from '../test/support/report-mock.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { demoSeed } from '../test/support/demo-seed.mjs';

const operationsDir = fileURLToPath(new URL('..', import.meta.url));
const [coachmateArg, portArg] = process.argv.slice(2);
if (!coachmateArg) throw new Error('Pass the isolated CoachMate apps/assessment-console directory');
const coachmateDir = resolve(coachmateArg);
const port = Number(portArg || 45882);
const host = '127.0.0.1';
const { createHandler: assessmentHandler } = await import(pathToFileURL(join(coachmateDir, 'src/http-app.mjs')));
const store = createMemoryStore(demoSeed());
const tv = createTvMock({ overlay: (snapshot) => reports.overlay(snapshot) });
const reports = createReportMock(tv);
const sharedConfig = {
  secret: 'local-mock-session-secret', pepper: '', localPublicMount: true,
  sessionCacheTtlMs: 0, tvDeviceCacheTtlMs: 0
};
const surfaces = {
  assessment: assessmentHandler({
    store, config: { ...sharedConfig, staticDir: join(coachmateDir, 'dist-split') }
  }),
  operations: operationsHandler({
    store,
    config: {
      ...sharedConfig, staticDir: join(operationsDir, 'dist-web'),
      reportDir: join(operationsDir, 'report'), reportUpstream: reports,
      performanceDir: join(operationsDir, 'performance'),
      performanceMock: (selection) => reports.overlay(performanceSeed(selection), selection),
      tasksUpstream: createTasksMock(), tvUpstream: tv, tvDir: join(operationsDir, 'tv')
    }
  })
};

function chooseSurface(url) {
  const path = url.pathname.replace(/^\/assessment(?=\/|$)/, '') || '/';
  const operationsPath = /^\/(?:ops-assets|performance|tasks|social-media|report|tv-control|tv)(?:\/|$)/;
  const operationsApi = /^\/api\/(?:performance|tasks|report|tv|auth\/wecom)(?:\/|$)/;
  return operationsPath.test(path) || operationsApi.test(path) ? 'operations' : 'assessment';
}

function listen(server, targetPort = 0) {
  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(targetPort, host, () => done(server.address().port));
  });
}
const backends = Object.fromEntries(await Promise.all(Object.entries(surfaces).map(async ([key, handler]) => {
  const server = createServer((incoming, response) => {
    const url = new URL(incoming.url, 'http://' + host);
    if (chooseSurface(url) !== key) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      return response.end('Route belongs to the other local backend');
    }
    return handler(incoming, response);
  });
  return [key, await listen(server)];
})));
const edge = createServer((incoming, response) => {
  const url = new URL(incoming.url, 'http://' + host);
  const owner = chooseSurface(url);
  const upstream = request({
    host, port: backends[owner], path: incoming.url, method: incoming.method,
    headers: { ...incoming.headers, 'x-forwarded-proto': 'http' }
  }, (result) => {
    response.writeHead(result.statusCode, { ...result.headers, 'x-local-surface': owner });
    result.pipe(response);
  });
  upstream.on('error', () => {
    response.writeHead(502);
    response.end('Local split backend unavailable');
  });
  incoming.on('aborted', () => upstream.destroy());
  incoming.pipe(upstream);
});
await listen(edge, port);
console.log(JSON.stringify({ port, backends, mode: 'synthetic-only' }));
