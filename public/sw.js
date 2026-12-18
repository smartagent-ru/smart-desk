const prefix = 'cockpit-lite-shell-'
const cacheName = prefix + '2'
const publicFiles = new Set(['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'])

self.addEventListener('install', () => {
  void self.skipWaiting()
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys()
    await Promise.all(names.filter(name => name.startsWith(prefix) && name !== cacheName).map(name => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const { request } = event
  const url = new URL(request.url)
  // Let the browser handle API requests and WebSockets directly.
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      url.pathname.startsWith('/api/') || url.pathname === '/ws') return

  const navigation = request.mode === 'navigate' && url.pathname === '/'
  if (!navigation && !url.pathname.startsWith('/assets/') && !publicFiles.has(url.pathname)) return
  event.respondWith(networkFirst(event, request, navigation))
})

async function networkFirst(event, request, navigation) {
  // The root always serves the same shell, including for links with chat IDs.
  const key = navigation ? '/' : request
  let response
  try {
    response = await fetch(request)
  } catch {
    const cached = await caches.open(cacheName).then(cache => cache.match(key)).catch(() => undefined)
    if (cached) return cached
    return navigation ? new Response(
      '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Smart Desk</title><p>Нет подключения. Подключитесь к сети и обновите страницу.</p></html>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    ) : Response.error()
  }
  if (response.status === 200 && !response.redirected &&
      !/\b(?:private|no-store)\b/i.test(response.headers.get('Cache-Control') ?? '')) {
    const saved = response.clone()
    event.waitUntil(caches.open(cacheName).then(cache => cache.put(key, saved)).catch(() => {}))
  }
  return response
}
