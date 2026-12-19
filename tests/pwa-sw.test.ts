import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

test('public/sw.js has no fetch handler, skips waiting on install, and purges legacy shell caches on activate', async () => {
  const source = await readFile(resolve('public/sw.js'), 'utf8')
  assert.doesNotMatch(source, /addEventListener\(\s*['"]fetch['"]/, 'sw.js must not intercept fetch events')
  assert.doesNotMatch(source, /\.clone\s*\(/, 'sw.js must not clone response streams')
  assert.doesNotMatch(source, /\.put\s*\(/, 'sw.js must not write to CacheStorage')

  const listeners = new Map<string, ((event: { waitUntil(promise: Promise<unknown>): void }) => void)[]>()
  const cacheStore = new Set(['cockpit-lite-shell-1', 'cockpit-lite-shell-2', 'cockpit-lite-shell-99', 'other-app-cache'])
  let skippedWaiting = 0
  let claimedClients = 0

  const selfMock = {
    addEventListener(type: string, handler: (event: { waitUntil(promise: Promise<unknown>): void }) => void) {
      const list = listeners.get(type) ?? []
      list.push(handler)
      listeners.set(type, list)
    },
    async skipWaiting() {
      skippedWaiting += 1
    },
    clients: {
      async claim() {
        claimedClients += 1
      }
    }
  }

  const cachesMock = {
    async keys() {
      return [...cacheStore]
    },
    async delete(name: string) {
      return cacheStore.delete(name)
    }
  }

  runInNewContext(source, { self: selfMock, caches: cachesMock })

  assert.equal(listeners.get('fetch'), undefined, 'no fetch listener should be registered')
  assert.equal(listeners.get('install')?.length, 1, 'install listener should be registered')
  assert.equal(listeners.get('activate')?.length, 1, 'activate listener should be registered')

  const installPromises: Promise<unknown>[] = []
  listeners.get('install')![0]({ waitUntil: promise => installPromises.push(promise) })
  assert.equal(installPromises.length, 1, 'install should pass skipWaiting() to event.waitUntil')
  await Promise.all(installPromises)
  assert.equal(skippedWaiting, 1)

  const activatePromises: Promise<unknown>[] = []
  listeners.get('activate')![0]({ waitUntil: promise => activatePromises.push(promise) })
  assert.equal(activatePromises.length, 1, 'activate should pass cleanup to event.waitUntil')
  await Promise.all(activatePromises)
  assert.equal(claimedClients, 1)
  assert.deepEqual([...cacheStore], ['other-app-cache'])
})

test('main.tsx registers /sw.js with updateViaCache: none', async () => {
  const source = await readFile(resolve('src/ui/main.tsx'), 'utf8')
  assert.match(source, /serviceWorker\.register\('\/sw\.js',\s*\{\s*updateViaCache:\s*'none'\s*\}\)/)
})
