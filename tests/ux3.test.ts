import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { importJsonl } from '../src/adapters/legacy-jsonl.js'
import { loadConfig } from '../src/core/config.js'
import { createServer } from '../src/server/index.js'
import { answerPrefix } from '../src/shared/protocol.js'
import { openDb } from '../src/storage/db.js'
import { createChat } from '../src/storage/history.js'
import { classifySender, visibleMessageText } from '../src/storage/senders.js'
import { autoSeen } from '../src/ui/seen.js'
import { applyOlderPage, computeOlderScrollTop, shouldAutoLoadOlder } from '../src/ui/history-paging.js'
import type { HistoryMessage, HistoryPage } from '../src/shared/protocol.js'
import { fixture, scratch } from './helpers.mjs'

async function setup(t: TestContext) {
  const { directory, clean } = await scratch()
  t.after(clean)
  const path = join(directory, 'fixture.toml')
  await writeFile(path, '[auth.display_names]\nalice = "Alice Example"')
  const config = loadConfig({ COCKPIT_CONFIG: path, COCKPIT_DATA_DIR: join(directory, 'data'),
    COCKPIT_AGY_BIN: fixture, COCKPIT_AUTH_MODE: 'proxy' })
  const { app, db } = await createServer(config)
  t.after(() => app.close())
  return { app, db, config, directory, headers: { 'x-cockpit-user': 'alice' } }
}

test('authorized file previews and downloads stay inside canonical file roots', async t => {
  const { app, config, directory, headers } = await setup(t)
  assert.deepEqual(config.allowedFileRoots, [config.dataDir])
  const safe = join(config.dataDir, 'notes.md')
  const outsideDir = join(directory, 'data-other')
  const outside = join(outsideDir, 'outside.txt')
  const escape = join(config.dataDir, 'shortcut.txt')
  await mkdir(outsideDir)
  await Promise.all([writeFile(safe, '<b>literal</b>'), writeFile(outside, 'outside'), symlink(outside, escape)])
  const url = (path: string, download = false) => '/api/files?' + new URLSearchParams({ path, ...(download && { download: '1' }) })
  assert.equal((await app.inject({ url: url(safe) })).statusCode, 401)
  const preview = await app.inject({ url: url(safe), headers })
  assert.equal(preview.statusCode, 200)
  assert.equal(preview.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(preview.headers['x-content-type-options'], 'nosniff')
  assert.equal(preview.body, '<b>literal</b>')
  const download = await app.inject({ url: url(safe, true), headers })
  assert.equal(download.statusCode, 200)
  assert.match(String(download.headers['content-disposition']), /^attachment; filename="notes.md"/)
  assert.equal(download.body, preview.body)
  for (const forbidden of [outside, config.dataDir + '/../data-other/outside.txt', escape, 'notes.md']) {
    assert.equal((await app.inject({ url: url(forbidden), headers })).statusCode, 403)
  }
  for (const missing of [config.dataDir, join(config.dataDir, 'missing.txt')]) {
    assert.equal((await app.inject({ url: url(missing), headers })).statusCode, 404)
  }
  const svg = join(config.dataDir, 'sample.svg')
  await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const image = await app.inject({ url: url(svg), headers })
  assert.equal(image.headers['content-type'], 'image/svg+xml')
  assert.match(String(image.headers['content-security-policy']), /sandbox/)
})

test('legacy sender markers, service formats and cross-chat labels', () => {
  for (const marker of ['\u2063\u200c\u200b\u200c\u2063', '\u200c\u200c']) {
    const human = marker + '🤖 Служба python3'
    assert.deepEqual(classifySender('user', human), { senderKind: 'human', senderLabel: 'Вы' })
    assert.equal(visibleMessageText(human), '🤖 Служба python3')
  }
  assert.deepEqual(classifySender('user', '🤖 Служба python3: /opt/example/worker.py'), {
    senderKind: 'script', senderLabel: 'Служба «python3»', senderSource: '/opt/example/worker.py'
  })
  for (const prefix of ['⛔ Делегат', '✓ Делегат', '⚠️ Падение делегата', 'От фонового воркера', 'Делегат:',
    '[delegate:', 'Сторож ', 'Сводка полосы', 'Суточный итог', '[AUTOFIX]', 'Переоткрыта https', 'Итог\nКод письма:', 'Итог\nЛог: /tmp/task.log']) {
    assert.equal(classifySender('user', prefix + ' пример').senderKind, 'script', prefix)
  }
  for (const prefix of ['✉️ От чата ', 'От чата ']) {
    assert.deepEqual(classifySender('user', prefix + '«Мастер ИИ»: результат'), {
      senderKind: 'chat', senderLabel: 'Чат «Мастер ИИ»'
    })
  }
  assert.equal(classifySender('user', 'Обычное сообщение').senderKind, 'human')
  assert.equal(classifySender('assistant', 'От чата «Пример»').senderKind, 'agent')
})

test('sender migration upgrades old rows once and preserves their original text and IDs', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const old = openDb(directory)
  const chat = createChat(old, { id: 'legacy', owner: 'alice', title: 'История', profileId: 'default' })
  // Version 8 is the last schema before sender attribution.
  old.exec(`ALTER TABLE messages DROP COLUMN sender_kind;
    ALTER TABLE messages DROP COLUMN sender_label;
    ALTER TABLE messages DROP COLUMN sender_source;
    ALTER TABLE messages DROP COLUMN bridge_staging;
    ALTER TABLE chats DROP COLUMN bridge_enabled;
    ALTER TABLE queue_items DROP COLUMN bridge_source;
    DROP TABLE tts_providers;
    PRAGMA user_version=8`)
  const original = '\u200c\u200cКод письма: пример'
  const insert = old.prepare('INSERT INTO messages(id,chat_id,role,text,created_at) VALUES (?,?,?,?,?)')
  insert.run('human', chat.id, 'user', original, 1)
  insert.run('script', chat.id, 'user', '[AUTOFIX]', 2)
  insert.run('agent', chat.id, 'assistant', 'Ответ', 3)
  old.close()
  for (let attempt = 0; attempt < 2; attempt++) {
    const upgraded = openDb(directory)
    try {
      const rows = upgraded.prepare('SELECT row_id,text,sender_kind,sender_label FROM messages ORDER BY row_id').all()
      assert.deepEqual(rows.map(row => Object.values(row)), [
        [1, original, 'human', 'Вы'], [2, '[AUTOFIX]', 'script', 'AUTOFIX'], [3, 'Ответ', 'agent', 'Агент']
      ])
    } finally { upgraded.close() }
  }
})

test('both send routes preserve attribution and jumps span history pages', async t => {
  const { app, db, config, directory, headers } = await setup(t)
  const source = join(directory, 'legacy.jsonl')
  await writeFile(source, [
    { role: 'user', text: '\u200c\u200cОт чата «Человек»', ts: 1 },
    { role: 'user', text: 'От чата «Сосед»', ts: 2 }
  ].map(item => JSON.stringify(item)).join('\n') + '\n')
  await importJsonl(db, { id: 'legacy', file: source, title: 'История', owner: 'alice', chatId: 'chat',
    profileId: 'default', format: 'normalized', aliases: [] })
  const route = '/api/chats/chat'
  const get = async (tail: string) => {
    const response = await app.inject({ url: route + tail, headers })
    assert.equal(response.statusCode, 200)
    return response.json()
  }
  const old = await get('/messages')
  assert.deepEqual(old.messages.map(row => [row.senderKind, row.senderLabel, row.text]), [
    ['human', 'Вы', 'От чата «Человек»'], ['chat', 'Чат «Сосед»', 'От чата «Сосед»']
  ])
  const olderHuman = old.messages[0].id
  const olderRowId = db.prepare('SELECT row_id FROM messages WHERE id=?').get(olderHuman)?.row_id
  await app.inject({ method: 'POST', url: route + '/queue/pause', headers, payload: { paused: true } })
  const insert = db.prepare('INSERT INTO messages(id,chat_id,role,text,created_at) VALUES (?,\'chat\',?,?,?)')
  insert.run('old-question', 'assistant', answerPrefix + ' старый', 10)
  for (let i = 0; i < 55; i++) insert.run('service-' + i, 'user', 'От фонового воркера', 20)
  insert.run('fake-question', 'user', '[AUTOFIX] ' + answerPrefix, 21)
  insert.run('quoted', 'assistant', 'Цитата ' + answerPrefix, 22)
  insert.run('new-question', 'assistant', answerPrefix + ' новый', 23)

  const post = async (url: string, payload: object, extraHeaders = {}) => {
    const response = await app.inject({ method: 'POST', url, headers: { ...headers, ...extraHeaders }, payload })
    assert.equal(response.statusCode, 202)
    return response.json().messageId
  }
  const human = await post(route + '/messages', { clientMessageId: 'human', text: 'От чата «цитата человека»' })
  const script = await post(route + '/messages', { clientMessageId: 'script', text: 'Event', senderKind: 'script',
    senderLabel: 'Сводка', senderSource: '/opt/example/task.sh' })
  const chat = await post('/api/sessions/chat/queue', { clientMessageId: 'mail', text: 'Event', senderSource: 'neighbor' },
    { 'x-cockpit-sender': 'Чат «Сосед»' })
  const headerScript = await post('/api/sessions/chat/queue', { clientMessageId: 'script-header', text: 'Event' },
    { 'x-cockpit-script': '/opt/example/runner.py' })
  const { messages, cursor } = await get('/messages?limit=5')
  assert.ok(cursor)
  assert.deepEqual(messages.filter(row => [human, script, chat, headerScript].includes(row.id))
    .map(row => [row.senderKind, row.senderLabel, row.senderSource]), [
    ['human', 'alice', undefined], ['script', 'Сводка', '/opt/example/task.sh'],
    ['chat', 'Чат «Сосед»', 'neighbor'], ['script', 'Скрипт · runner.py', '/opt/example/runner.py']
  ])
  for (const [query, expected] of [['mine&direction=up', human], ['mine&direction=up&from=' + human, olderHuman],
    ['mine&direction=down&before=' + olderRowId, human], ['mine&direction=down&from=' + human, null],
    ['questions&direction=up', 'new-question'], ['questions&direction=up&from=new-question', 'old-question'],
    ['questions&direction=down&from=old-question', 'new-question']]) {
    assert.equal((await get('/jump?mode=' + query)).messageId, expected)
  }
})

test('automatic read waits for a visible tab at the latest page and cancels pending work', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tab = Object.assign(new EventTarget(), { visibilityState: 'hidden' as DocumentVisibilityState })
  let atLatest = true
  let calls = 0
  const stop = autoSeen(tab, () => atLatest, () => { calls++ })
  t.mock.timers.tick(500)
  assert.equal(calls, 0)
  const visible = () => {
    tab.visibilityState = 'visible'
    tab.dispatchEvent(new Event('visibilitychange'))
  }
  visible()
  t.mock.timers.tick(299)
  atLatest = false
  t.mock.timers.tick(1)
  assert.equal(calls, 0)
  atLatest = true
  visible()
  t.mock.timers.tick(150)
  visible()
  t.mock.timers.tick(299)
  assert.equal(calls, 0)
  t.mock.timers.tick(1)
  assert.equal(calls, 1)
  visible()
  stop()
  t.mock.timers.tick(500)
  assert.equal(calls, 1)
})

test('older history paging merges windows, prevents double scroll shift and gates top auto-load', () => {
  const msg = (id: string, seq: number, createdAt: number): HistoryMessage => ({
    id, seq, role: 'user', text: id, createdAt, quote: null, attachments: [], toolSteps: []
  })
  const current: HistoryPage = {
    messages: [msg('m3', 3, 300), msg('m4', 4, 400)],
    cursor: 'm3',
    nextCursor: 'm4',
    total: 5,
    afterCount: 1,
    seenSeq: 2
  }
  const older: HistoryPage = {
    messages: [msg('m1', 1, 100), msg('m2', 2, 200)],
    cursor: null,
    nextCursor: 'm2',
    total: 5,
    afterCount: 3
  }
  const merged = applyOlderPage(current, older)
  assert.deepEqual(merged.messages.map(entry => entry.id), ['m1', 'm2', 'm3', 'm4'])
  assert.equal(merged.cursor, null)
  assert.equal(merged.nextCursor, 'm4')
  assert.equal(merged.afterCount, 1)
  assert.equal(merged.seenSeq, 2)

  // Defensive guard: if server repeats the exact same window and cursor, stop paging.
  const stuck = applyOlderPage(current, { ...current, messages: [msg('m3', 3, 300)] })
  assert.equal(stuck.cursor, null)

  // Scroll anchor: no browser overflow-anchor shift -> restore exact delta.
  assert.equal(
    computeOlderScrollTop({ id: 'm3', top: 100, beforeHeight: 1000, beforeTop: 0 }, { scrollTop: 0, scrollHeight: 2800, anchorTop: 1900 }),
    1800
  )
  // Browser overflow-anchor already kept anchor at top=100 -> do not double-shift.
  assert.equal(
    computeOlderScrollTop({ id: 'm3', top: 100, beforeHeight: 1000, beforeTop: 30 }, { scrollTop: 1830, scrollHeight: 2800, anchorTop: 100 }),
    null
  )
  // Fallback when anchor node is absent.
  assert.equal(
    computeOlderScrollTop({ top: 0, beforeHeight: 1000, beforeTop: 20 }, { scrollTop: 20, scrollHeight: 2500 }),
    1520
  )

  const base = { scrollTop: 0, scrollHeight: 2000, clientHeight: 600, cursor: 'm3', opening: false, loadingOlder: false, landingPending: false }
  assert.equal(shouldAutoLoadOlder(base), true)
  assert.equal(shouldAutoLoadOlder({ ...base, scrollTop: 80 }), true)
  assert.equal(shouldAutoLoadOlder({ ...base, scrollTop: 81 }), false)
  assert.equal(shouldAutoLoadOlder({ ...base, cursor: null }), false)
  assert.equal(shouldAutoLoadOlder({ ...base, opening: true }), false)
  assert.equal(shouldAutoLoadOlder({ ...base, loadingOlder: true }), false)
  assert.equal(shouldAutoLoadOlder({ ...base, landingPending: true }), false)
  assert.equal(shouldAutoLoadOlder({ ...base, scrollHeight: 600, clientHeight: 600 }), false)
})
