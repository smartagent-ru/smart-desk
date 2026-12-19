const prefix = 'cockpit-lite-shell-'

// Keep the service worker free of fetch interception so Chromium / Android WebAPK
// uses its no-fetch-handler fast path for `/` and immutable `/assets/*` instead of
// teeing response streams through CacheStorage. Existing clients upgrade into this
// worker and purge legacy `cockpit-lite-shell-*` caches on activation.
self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys()
    await Promise.all(names.filter(name => name.startsWith(prefix)).map(name => caches.delete(name)))
    await self.clients.claim()
  })())
})
