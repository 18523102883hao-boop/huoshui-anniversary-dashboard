import { chromium, test as playwright } from '@playwright/test';

export { expect } from '@playwright/test';

export const test = playwright.extend({
  context: async ({ contextOptions }, use, info) => {
    // Chromium's single-process mode on sandboxed macOS needs a fresh process per context.
    const { viewport, screen, deviceScaleFactor, isMobile, hasTouch, userAgent, baseURL, launchOptions } = info.project.use;
    const browser = await chromium.launch(launchOptions);
    try {
      const context = await browser.newContext({
        ...contextOptions, viewport, screen, deviceScaleFactor, isMobile, hasTouch, userAgent, baseURL,
        serviceWorkers: 'block'
      });
      await context.route('**/*', (route) => {
        const url = new URL(route.request().url());
        return url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
          [new URL(String(baseURL)).port, '8787'].includes(url.port) ? route.continue() : route.abort();
      });
      await use(context);
      await context.close();
    } finally {
      await browser.close();
    }
  }
});
