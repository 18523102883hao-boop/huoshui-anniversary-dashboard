import { defineConfig } from '@playwright/test';

const port = 45882;
const coachmate = process.env.LOCAL_COACHMATE_CONSOLE;
if (!coachmate) throw new Error('Set LOCAL_COACHMATE_CONSOLE to the isolated console directory');

export default defineConfig({
  testDir: '.', testMatch: /report\.spec\.ts/, workers: 1, timeout: 60000,
  outputDir: '../test-results/split',
  use: {
    baseURL: 'http://127.0.0.1:' + port,
    launchOptions: {
      executablePath: process.env.LOCAL_CHROME,
      args: ['--no-proxy-server', '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    }
  },
  webServer: {
    command: 'node scripts/split-local.mjs "$LOCAL_COACHMATE_CONSOLE" 45882',
    cwd: new URL('..', import.meta.url).pathname,
    url: 'http://127.0.0.1:' + port + '/assessment/api/health',
    reuseExistingServer: false
  }
});
