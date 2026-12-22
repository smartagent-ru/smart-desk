import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { createServer } from '../src/server/index.js'
import { createChat } from '../src/storage/history.js'
import { Users } from '../src/storage/users.js'
import { isImageAttachment, renderMessageHtml } from '../src/ui/components.js'
import { extractLocalImagePaths, isImagePath, resolveLocalFileHref } from '../src/ui/inline-images.js'
import { createLightboxHistoryController, isLightboxHistoryState } from '../src/ui/lightbox.js'
import { createDrawerHistoryController, isDrawerHistoryState, type DrawerHistoryLike } from '../src/ui/mobile-drawer.js'
import { fixture, scratch } from './helpers.mjs'

interface HistoryEntry {
  state: unknown
  url: string
}

function createFakeHistory(initialUrl: string, initialState: unknown = null) {
  const entries: HistoryEntry[] = [{ state: initialState, url: initialUrl }]
  let index = 0
  let backCalls = 0
  const pendingBackTasks: Array<() => void> = []

  const history: DrawerHistoryLike = {
    get state() {
      return entries[index]?.state ?? null
    },
    pushState(data: unknown, _unused: string, url?: string | URL | null) {
      entries.splice(index + 1)
      const nextUrl = url ? String(url) : entries[index].url
      entries.push({ state: data, url: nextUrl })
      index = entries.length - 1
    },
    replaceState(data: unknown, _unused: string, url?: string | URL | null) {
      const nextUrl = url ? String(url) : entries[index].url
      entries[index] = { state: data, url: nextUrl }
    },
    back() {
      backCalls++
      pendingBackTasks.push(() => {
        if (index > 0) index--
      })
    },
  }

  return {
    history,
    getHref: () => entries[index].url,
    getIndex: () => index,
    getBackCalls: () => backCalls,
    flushBack(onPop: () => void) {
      const task = pendingBackTasks.shift()
      assert.ok(task, 'expected a queued history.back()')
      task()
      onPop()
    },
    simulateUserBack(onPop: () => void) {
      assert.ok(index > 0, 'cannot go back past initial entry')
      index--
      onPop()
    },
  }
}

test('extractLocalImagePaths extracts unique local images from all 4 formats and ignores web/non-image paths', () => {
  const text = [
    '1. File link: [shot-1.png](file:///var/lib/lane/issue-attachments/demo/01.png)',
    '2. Markdown image file://: ![Alt 2](file:///var/lib/lane/issue-attachments/demo/02.jpg)',
    '3. Markdown image bare abs: ![Alt 3](/var/lib/lane/issue-attachments/demo/03.webp)',
    '4. Markdown link bare abs: [Avito](/root/work/demo/04.JPEG)',
    '5. Bare path in backticks: `/nvme/work/shots/05.gif` and trailing punct /tmp/shots/06.png.',
    'Duplicate of 1: /var/lib/lane/issue-attachments/demo/01.png',
    'Ignored web-relative: ![logo](/images/water/cian.png) and [api](/api/files?path=/var/nope.png)',
    'Ignored remote: ![remote](https://example.com/root/work/remote.png) https://example.com/var/pic.jpg',
    'Ignored non-images: [readme](/root/work/README.md) /var/log/app.ts [doc](file:///tmp/report.pdf)',
  ].join('\n')

  assert.deepEqual(extractLocalImagePaths(text), [
    '/var/lib/lane/issue-attachments/demo/01.png',
    '/var/lib/lane/issue-attachments/demo/02.jpg',
    '/var/lib/lane/issue-attachments/demo/03.webp',
    '/root/work/demo/04.JPEG',
    '/nvme/work/shots/05.gif',
    '/tmp/shots/06.png',
  ])
})

test('extractLocalImagePaths enforces maximum count and handles encoded file:// paths', () => {
  const many = Array.from({ length: 15 }, (_, i) => `/tmp/shot-${i}.png`).join(' ')
  assert.equal(extractLocalImagePaths(many).length, 12)
  assert.equal(extractLocalImagePaths(many, 3).length, 3)
  assert.deepEqual(extractLocalImagePaths('[x](file:///tmp/my%20shot.png)'), ['/tmp/my shot.png'])
  assert.equal(isImagePath('/tmp/a.PNG'), true)
  assert.equal(isImagePath('/tmp/a.md'), false)
  assert.equal(resolveLocalFileHref('/images/logo.png'), undefined)
  assert.equal(resolveLocalFileHref('/root/work/01.jpg'), '/root/work/01.jpg')
})

test('renderMessageHtml renders lightbox links for local images, fixes ![alt](...) and [label](/root/...)', () => {
  const html = renderMessageHtml([
    '[shot](file:///var/lib/lane/a/01.png)',
    '[Avito](/root/work/demo/02.jpg)',
    '![Preview](/var/lib/lane/a/03.webp)',
    '![Remote](https://example.com/chart.png)',
    '![Relative](/images/water/cian.png)',
    '[Notes](/root/work/notes.md)',
    'Bare: /tmp/shot-4.png.',
  ].join('\n\n'), true)

  assert.match(html, /data-lightbox-src="\/api\/files\?path=%2Fvar%2Flib%2Flane%2Fa%2F01\.png"/)
  assert.match(html, /data-lightbox-download="\/api\/files\?path=%2Fvar%2Flib%2Flane%2Fa%2F01\.png&amp;download=1"/)
  assert.match(html, /data-lightbox-src="\/api\/files\?path=%2Froot%2Fwork%2Fdemo%2F02\.jpg"[^>]*>Avito<\/a>/)
  assert.match(html, /data-lightbox-src="\/api\/files\?path=%2Fvar%2Flib%2Flane%2Fa%2F03\.webp"[^>]*>Preview<\/a>/)
  assert.match(html, /href="https:\/\/example\.com\/chart\.png"[^>]*referrerpolicy="no-referrer"[^>]*data-lightbox-src="https:\/\/example\.com\/chart\.png"/)
  assert.doesNotMatch(html, /\/images\/water\/cian\.png/)
  assert.match(html, />Relative</)
  // Non-image markdown file is clickable but has no data-lightbox-src
  assert.match(html, /href="\/api\/files\?path=%2Froot%2Fwork%2Fnotes\.md"[^>]*>Notes<\/a>/)
  assert.doesNotMatch(html, /data-lightbox-src="\/api\/files\?path=%2Froot%2Fwork%2Fnotes\.md"/)
  // Bare image path strips trailing dot
  assert.match(html, /data-lightbox-src="\/api\/files\?path=%2Ftmp%2Fshot-4\.png"/)
})

test('lightbox history closes on Android Back popstate without extra back() and cleans up on UI close', () => {
  const fake = createFakeHistory('https://desk.local/?chat=alpha', { keep: true })
  const lightbox = createLightboxHistoryController(fake.history)
  let open = false

  open = true
  lightbox.onOpen()
  assert.equal(fake.getIndex(), 1)
  assert.equal(isLightboxHistoryState(fake.history.state), true)

  // Android Back closes lightbox
  fake.simulateUserBack(() => {
    const handled = lightbox.onPopState(open, () => { open = false })
    assert.equal(handled, true)
  })
  assert.equal(open, false)
  lightbox.onClose()
  assert.equal(fake.getBackCalls(), 0)
  assert.equal(fake.getIndex(), 0)

  // Open again and close via button/Escape
  open = true
  lightbox.onOpen()
  assert.equal(fake.getIndex(), 1)
  open = false
  lightbox.onClose()
  assert.equal(fake.getBackCalls(), 1)
  fake.flushBack(() => {
    const handled = lightbox.onPopState(open, () => { assert.fail('should not re-close') })
    assert.equal(handled, true)
  })
  assert.equal(fake.getIndex(), 0)
})

test('lightbox history does not conflict with mobile-drawer history', () => {
  const fake = createFakeHistory('https://desk.local/?chat=alpha')
  const drawer = createDrawerHistoryController(fake.history, fake.getHref)
  const lightbox = createLightboxHistoryController(fake.history)
  let drawerOpen = false
  let lightboxOpen = false

  const dispatchPop = () => {
    if (lightbox.onPopState(lightboxOpen, () => { lightboxOpen = false })) return
    drawer.onPopState(drawerOpen, () => { drawerOpen = false })
  }

  // Open drawer, then open lightbox
  drawerOpen = true
  drawer.onDrawerOpen(390)
  assert.equal(isDrawerHistoryState(fake.history.state), true)

  lightboxOpen = true
  lightbox.onOpen()
  assert.equal(isLightboxHistoryState(fake.history.state), true)
  assert.equal(isDrawerHistoryState(fake.history.state), false)
  assert.equal(fake.getIndex(), 2)

  // First Android Back closes ONLY lightbox
  fake.simulateUserBack(dispatchPop)
  assert.equal(lightboxOpen, false)
  assert.equal(drawerOpen, true)
  lightbox.onClose()
  assert.equal(fake.getIndex(), 1)
  assert.equal(isDrawerHistoryState(fake.history.state), true)

  // Second Android Back closes drawer
  fake.simulateUserBack(dispatchPop)
  assert.equal(drawerOpen, false)
  drawer.onDrawerClose()
  assert.equal(fake.getIndex(), 0)
})

test('isImageAttachment detects images by id extension, mime type, or file name', () => {
  assert.equal(isImageAttachment('abc123.png'), true)
  assert.equal(isImageAttachment('abc123.JPEG'), true)
  assert.equal(isImageAttachment('abc123.webp'), true)
  assert.equal(isImageAttachment('abc123.gif'), true)
  assert.equal(isImageAttachment('abc123.bin', { id: 'abc123.bin', mime: 'image/png', size: 12, name: null }), true)
  assert.equal(isImageAttachment('abc123.bin', { id: 'abc123.bin', mime: 'application/octet-stream', size: 12, name: 'photo.jpg' }), true)
  assert.equal(isImageAttachment('abc123.txt', { id: 'abc123.txt', mime: 'text/plain', size: 12, name: 'notes.txt' }), false)
  assert.equal(isImageAttachment('abc123.pdf'), false)
})

test('GET /api/files authorizes restricted user for images referenced in all 4 formats', async (t: TestContext) => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const configPath = join(directory, 'fixture.toml')
  await writeFile(configPath, `[server]\nallowed_file_roots = [${JSON.stringify(directory)}]\n`)
  const config = loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: join(directory, 'data'),
    COCKPIT_AGY_BIN: fixture,
    COCKPIT_AUTH_MODE: 'proxy',
  })
  const { app, db } = await createServer(config)
  t.after(() => app.close())

  const chat = createChat(db, { id: 'c1', owner: 'alice', title: 'Shots', profileId: 'default' })
  new Users(db).create({ username: 'bob', displayName: 'Bob', role: 'viewer', allowedChats: ['c1'], password: 'secret-password-123' })

  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const f1 = join(directory, 's1.png')
  const f2 = join(directory, 's2.png')
  const f3 = join(directory, 's3.png')
  const f4 = join(directory, 's4.png')
  const unlinked = join(directory, 'secret.png')
  await Promise.all([f1, f2, f3, f4, unlinked].map(file => writeFile(file, png)))

  db.prepare('INSERT INTO messages(id,chat_id,role,text,created_at) VALUES (?,?,?,?,?)').run(
    'm1',
    chat.id,
    'assistant',
    `[one](file://${f1}) [two](${f2}) ![three](${f3}) bare ${f4}.`,
    Date.now(),
  )

  const headers = { 'x-cockpit-user': 'bob' }
  for (const file of [f1, f2, f3, f4]) {
    const res = await app.inject({ url: '/api/files?' + new URLSearchParams({ path: file }), headers })
    assert.equal(res.statusCode, 200, `expected 200 for ${file}`)
    assert.equal(res.headers['content-type'], 'image/png')
  }
  const denied = await app.inject({ url: '/api/files?' + new URLSearchParams({ path: unlinked }), headers })
  assert.equal(denied.statusCode, 404)
})
