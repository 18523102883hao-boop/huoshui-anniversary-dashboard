/**
 * 办公室实时电视大屏静态资源白名单：
 * 仅允许明确列出的 HTML、CSS、JS、MP3、JPG、vendor JS 文件；
 * 绝不允许访问任何隐藏文件、.bak、supabase.min.js、cloud.js、sw.js 或 deal-bgm.mp3。
 */
const TV_PREFIX = '/tv/';

export const TV_PUBLIC_ASSETS = Object.freeze(new Set([
  'logo.jpg',
  'assets/tv-base.css',
  'assets/tv-app.js',
  'assets/tv-pair.css',
  'assets/tv-pair.js',
  'assets/modern-theme.css',
  'assets/reference-layout.css',
  'assets/countdown-motion.css',
  'assets/countdown-motion.js',
  'assets/shader-effects.css',
  'assets/dual-skin.js',
  'assets/dashboard-shaders.js',
  'assets/shaders-v4.0.4.bundle.js',
  'assets/vendor/confetti.browser.min.js',
  'assets/vendor/echarts.min.js',
  'assets/ph-0.jpg',
  'assets/ph-1.jpg',
  'assets/ph-2.jpg',
  'assets/bgm-0.mp3',
  'assets/bgm-1.mp3',
  'assets/bgm-3.mp3',
  'assets/bgm-4.mp3',
  'assets/bgm-5.mp3',
  'assets/bgm-6.mp3',
  'assets/bgm-7.mp3',
  'assets/bgm-8.mp3'
]));

export function isTvPath(pathname) {
  return pathname === '/tv' || pathname.startsWith(TV_PREFIX);
}

export function isTvMainPagePath(pathname) {
  return pathname === '/tv' || pathname === '/tv/' || pathname === '/tv/index.html';
}

export function isTvPairPagePath(pathname) {
  return pathname === '/tv/pair' || pathname === '/tv/pair/' || pathname === '/tv/pair.html';
}

export function parseTvPublicAsset(pathname) {
  if (!pathname.startsWith(TV_PREFIX)) return null;
  const relative = pathname.slice(TV_PREFIX.length);
  if (!relative || relative.includes('..') || relative.includes('%') || relative.includes('\\')) return null;
  return TV_PUBLIC_ASSETS.has(relative) ? relative : null;
}
