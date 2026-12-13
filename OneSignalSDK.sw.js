// 静语·星降 Service Worker（放在网站根目录，替换原来的 OneSignalSDK.sw.js）
// 1) 第一行必须加载 OneSignal，推送/通知点击由它处理
importScripts("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js");

// 2) 应用外壳缓存：被系统杀掉后重新打开，页面和 CDN 库直接从本地读，秒开
const CACHE = 'lorstar-shell-v2';
const SHELL = ['/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png'];
const CDN_HOSTS = ['unpkg.com', 'cdn.tailwindcss.com', 'cdn.jsdelivr.net',
                   'fonts.googleapis.com', 'fonts.gstatic.com'];

// 带“被重定向过”标记的响应不能直接用来回应页面导航（浏览器会报错），
// Netlify 会把 /index.html 重定向到 /，所以存入和取出时都重建一份干净的响应。
const cleanResponse = async (res) => {
  if (!res.redirected) return res;
  const body = await res.blob();
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
};

const putCache = async (key, res) => {
  try {
    if (!res || !(res.ok || res.type === 'opaque')) return;
    const c = await caches.open(CACHE);
    await c.put(key, await cleanResponse(res.clone()));
  } catch (err) {}
};

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    await Promise.all(SHELL.map(async (u) => {
      try { await putCache(u, await fetch(u, { cache: 'reload' })); } catch (err) {}
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lorstar-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // 页面本身：网络优先（3 秒超时），失败/超时用缓存 —— 更新能及时拿到，断网/慢网也能打开
  if (req.mode === 'navigate' && url.origin === location.origin) {
    e.respondWith((async () => {
      const netPromise = fetch(req).then(async (net) => {
        if (net.ok) await putCache('/index.html', net.clone());
        return net;
      });
      // 事件开始时就登记：即使页面已先用缓存打开，网络响应晚到后仍能完成缓存更新
      e.waitUntil(netPromise.catch(() => {}));
      try {
        return await Promise.race([
          netPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))
        ]);
      } catch (err) {
        // 网络慢或断网：有缓存就先用缓存；没有缓存（首次安装/缓存被清）就继续等网络，绝不直接报错
        const cached = await caches.match('/index.html');
        if (cached) { netPromise.catch(() => {}); return await cleanResponse(cached); }
        return netPromise.catch(() => Response.error());
      }
    })());
    return;
  }

  // CDN 库、字体、本站图标：缓存优先，后台静默更新
  if (CDN_HOSTS.includes(url.hostname) ||
      (url.origin === location.origin && /\.(png|json|js|css|woff2?)$/.test(url.pathname) && !url.pathname.includes('OneSignal'))) {
    e.respondWith((async () => {
      const cached = await caches.match(req);
      const refresh = fetch(req).then(async (r) => { await putCache(req, r.clone()); return r; }).catch(() => cached);
      e.waitUntil(refresh);
      return cached || refresh;
    })());
  }
  // 其它（workers.dev 接口、OneSignal 等）一律不拦截
});

// 3) 与页面的消息通道
self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'ping') {
    e.source && e.source.postMessage({ type: 'pong', ts: Date.now() });
  } else if (d.type === 'show-notification') {
    const { title, type, ...opts } = d;
    e.waitUntil(self.registration.showNotification(title || '新消息', opts));
  }
});

// 4) 点击本地弹出的聊天通知：聚焦已打开的 App 并通知页面切到聊天，不导航、不刷新
//    （OneSignal 服务器推送的通知仍由 OneSignal 自己的点击处理，这里不碰）
self.addEventListener('notificationclick', (e) => {
  const data = e.notification && e.notification.data;
  if (!data || data.type !== 'chat' || data.__onesignal) return;
  e.notification.close();
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const c = list.find((w) => w.url.startsWith(self.location.origin));
    if (c) {
      c.postMessage({ type: 'navigate-to-chat' });
      try { await c.focus(); } catch (err) {}
      return;
    }
    await self.clients.openWindow('/?openChat=1');
  })());
});
