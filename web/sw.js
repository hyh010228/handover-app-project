// 轻量 Service Worker：本地缓存 App Shell，实现再次打开秒进；后台静默更新
const CACHE = 'handover-shell-v8';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './config.js',
  './supabase-adapter.js',
  './vendor/supabase.min.js',
  './manifest.json'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 只缓存同源静态资源，Supabase API / 图片请求直接走网络
  if (url.origin !== self.location.origin) return;
  // 图标和 manifest 不经过缓存，保证“添加到主屏幕”拿到最新图标
  if (url.pathname.includes('/icons/') || url.pathname.endsWith('manifest.json')) return;

  // 页面本身走网络优先：保证发布后立即拿到最新 HTML（离线时回退缓存）
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((res) => {
        if (res && res.ok) caches.open(CACHE).then((c) => c.put('./index.html', res.clone()));
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const net = fetch(req).then((res) => {
        if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
        return res;
      }).catch(() => cached);
      return cached || net;
    })
  );
});
