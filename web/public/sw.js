const CACHE_NAME = 'bill-v2'
const STATIC_ASSETS = [
  '/',
  '/manifest.json',
]

// 安装：缓存静态资源并立即接管
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting()),
  )
})

// 激活：清理旧缓存并接管所有客户端
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) =>
        Promise.all(
          names.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

// 请求拦截：网络优先，失败走缓存
self.addEventListener('fetch', (event) => {
  const request = event.request

  // 只接管 GET；/api/ 一律不缓存；/updates/ 是 APK，不塞进 Cache Storage
  if (request.method !== 'GET') return
  if (request.url.includes('/api/')) return
  if (request.url.includes('/updates/')) return

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && response.type === 'basic') {
          const clone = response.clone()
          event.waitUntil(
            caches.open(CACHE_NAME)
              .then((cache) => cache.put(request, clone))
              .catch(() => {}),
          )
        }
        return response
      })
      .catch(() =>
        caches.match(request).then((cached) => cached || new Response('Offline', { status: 503 })),
      ),
  )
})
