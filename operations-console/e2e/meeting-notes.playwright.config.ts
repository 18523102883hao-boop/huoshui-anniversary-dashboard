import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.MEETING_NOTES_E2E_PORT || 45893);

/**
 * 事项 86 · 会议纪要 / 白板配图 / 逐字文稿 双端隔离验收配置：
 * - 后端使用专用合成场景 mock-server（MOCK_TASKS_SCENARIO=meeting-notes：全部任务初始存草稿 + 预置合成账号密码）；
 * - 桌面 1440×900 与手机 iPhone 390×844 两套视口分别验证并截图；
 * - 绝不连接线上环境或生产库。
 */
export default defineConfig({
  outputDir: process.env.MEETING_NOTES_E2E_OUTPUT || '../../.local-tmp/meeting-notes-e2e-results',
  testDir: '.',
  testMatch: /meeting-notes\.spec\.ts/,
  timeout: 90_000,
  expect: { timeout: 15_000 },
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
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, screen: { width: 1440, height: 900 } }
    },
    {
      name: 'mobile-iphone',
      use: {
        viewport: { width: 390, height: 844 },
        screen: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
      }
    }
  ],
  webServer: {
    command: `node scripts/mock-server.mjs ${PORT}`,
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, MOCK_TASKS_SCENARIO: 'meeting-notes' },
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000
  }
});
