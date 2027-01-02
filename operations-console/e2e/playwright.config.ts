import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT || 45892);
const useMockServer = process.env.E2E_USE_MOCK_SERVER === '1';
if (!process.env.LOCAL_COACHMATE_CONSOLE && !useMockServer) {
  throw new Error('Set LOCAL_COACHMATE_CONSOLE to the isolated assessment console');
}

/**
 * Phase 6 验收配置：
 * - 后端使用本地 Mock（真实 server BFF + 合成数据），绝不连接线上；
 * - 桌面 1440×900 与移动端 390×844 两套视口分别截图目检。
 */
export default defineConfig({
  outputDir: '../../.local-tmp/assessment-e2e-results',
  testDir: '.',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    launchOptions: {
      executablePath: process.env.LOCAL_CHROME,
      args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
        ...(process.platform === 'darwin' ? ['--single-process', '--no-zygote'] : [])]
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  projects: [
    {
      name: 'desktop',
      testMatch: /(admin|coach|performance|auth-session|tasks|manager-reports|s4-home|marketing|crm-pool|crm-p0|tv|report|report-bridge|wecom-sso)\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } }
    },
    {
      name: 'mobile',
      testMatch: /(mobile|performance|auth-session|tasks|manager-reports|s4-home|marketing|crm-pool|crm-p0)\.spec\.ts/,
      use: { ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 }
    }
  ],
  webServer: {
    command: useMockServer && !process.env.LOCAL_COACHMATE_CONSOLE
      ? `node scripts/mock-server.mjs ${PORT} --allow-reset`
      : `node scripts/split-local.mjs "$LOCAL_COACHMATE_CONSOLE" ${PORT} --allow-reset`,
    cwd: new URL('..', import.meta.url).pathname,
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000
  }
});
