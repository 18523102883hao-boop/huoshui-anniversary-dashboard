/* BUILD_VER: 20261013c —— 每次部署递增此行，触发 SW 更新并让已打开的大屏自动刷新 */
/* 大屏 Service Worker：强制同源资源走网络、绕过浏览器/ CDN 缓存，
   彻底解决「部署后大屏仍播旧页面/旧音频」的缓存问题。
   - install 立即激活(skipWaiting)
   - activate 接管所有已打开页面(clients.claim) → 触发 controllerchange → 页面自动刷新一次
   - fetch 对同源的导航/HTML/JS/CSS/MP3 用 cache:'reload' 强制拉最新 */
self.addEventListener('install', function(){ self.skipWaiting(); });

self.addEventListener('activate', function(e){
  e.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', function(e){
  var req = e.request;
  if (req.method !== 'GET') return;            // 非 GET 不动（如云数据库写操作）
  var url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return; // 只管同源，不动云 API 跨域请求
  var p = url.pathname;
  var isApp = req.mode === 'navigate'
           || p.endsWith('.html') || p.endsWith('.js') || p.endsWith('.css')
           || p.endsWith('.mp3')  || p.endsWith('.png') || p.endsWith('.svg');
  if (isApp) {
    e.respondWith(fetch(req, { cache: 'reload' }));
  }
});
