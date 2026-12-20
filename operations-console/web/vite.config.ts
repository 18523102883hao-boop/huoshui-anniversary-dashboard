import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * 构建约束（红线）：
 * 1. base: './' —— 同一份产物可挂在 /assessment/ 或 /console/ 下零配置运行；
 * 2. outDir: ../dist-web —— 由 server.mjs 单进程托管，零额外服务；
 * 3. 不使用任何外网 CDN，所有样式 / 脚本 / 图标随包构建。
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: '/assessment/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../dist-web',
    assetsDir: 'ops-assets',
    emptyOutDir: true,
    target: 'es2020',
    chunkSizeWarningLimit: 900
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: { '/api': 'http://127.0.0.1:4178' }
  }
});
