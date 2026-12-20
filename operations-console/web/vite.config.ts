import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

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
