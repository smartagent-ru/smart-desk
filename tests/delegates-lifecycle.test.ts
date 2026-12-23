import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { Hub } from '../src/core/hub.js'
import { Queue } from '../src/core/queue.js'
import type { Driver, DriverEvent, DriverSession } from '../src/drivers/types.js'
import { Attachments } from '../src/storage/attachments.js'
import { openDb } from '../src/storage/db.js'
import { createChat } from '../src/storage/history.js'
import { scratch, until } from './helpers.mjs'

function createSyntheticDriver() {
  const sessions = new Map<string, {
    emit: (event: DriverEvent) => void
    close: () => void
  }>()

  const driver: Driver = {
    async open(options) {
      const queue: DriverEvent[] = []
      let wake: (() => void) | undefined
      let closed = false
      const push = (event: DriverEvent) => {
        if (closed) return
        queue.push(event)
        wake?.()
        wake = undefined
      }
      const close = () => {
        if (closed) return
        closed = true
        wake?.()
        wake = undefined
      }
      sessions.set(options.chatId, { emit: push, close })
      const events: AsyncIterable<DriverEvent> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              while (!queue.length && !closed) {
                await new Promise<void>(resolve => { wake = resolve })
              }
              if (queue.length) return { value: queue.shift()!, done: false }
              return { value: undefined, done: true }
            }
          }
        }
      }
      const session: DriverSession = {
        events,
        async send(turn) {
          push({ type: 'accepted', generation: options.generation, turnId: turn.id, nativeId: 'native-' + options.chatId })
          push({
            type: 'delegate',
            generation: options.generation,
            delegate: {
              id: 'del-' + options.chatId,
              title: 'Synthetic delegate',
              status: 'running',
              messageId: turn.messageId,
              startedAt: Date.now(),
              finishedAt: null,
              detail: null
            },
            dependent: false
          })
          push({ type: 'turnEnd', generation: options.generation, turnId: turn.id, outcome: 'completed', text: 'ok', safeToRetry: false })
        },
        async interrupt() {},
        async close() { close() }
      }
      return session
    }
  }
  return { driver, sessions }
}

test('P0-4: recover() marks all running delegates as interrupted with finished_at and preserves finished ones', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const config = loadConfig({ COCKPIT_DATA_DIR: directory, COCKPIT_AUTH_MODE: 'local', COCKPIT_HOST: '127.0.0.1' })
  const { driver } = createSyntheticDriver()
  const queue = new Queue(db, hub, new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver }, config)
  t.after(async () => { await queue.close(); hub.close(); db.close() })

  const chatA = createChat(db, { owner: 'alice', title: 'Chat A', profileId: 'default' })
  const chatB = createChat(db, { owner: 'alice', title: 'Chat B', profileId: 'default' })
  const startedAt = Date.now() - 10_000

  db.prepare('INSERT INTO delegates VALUES (?,?,?,?,?,?,?,?)')
    .run(chatA.id, 'd-run-a', 'Running A', 'running', null, startedAt, null, null)
  db.prepare('INSERT INTO delegates VALUES (?,?,?,?,?,?,?,?)')
    .run(chatB.id, 'd-run-b', 'Running B', 'running', null, startedAt, null, null)
  db.prepare('INSERT INTO delegates VALUES (?,?,?,?,?,?,?,?)')
    .run(chatA.id, 'd-done-a', 'Done A', 'done', null, startedAt, startedAt + 500, 'ok')

  queue.recover()

  const rows = db.prepare('SELECT chat_id, id, status, finished_at FROM delegates ORDER BY id').all() as {
    chat_id: string; id: string; status: string; finished_at: number | null
  }[]
  assert.equal(rows.length, 3)

  const doneA = rows.find(r => r.id === 'd-done-a')!
  assert.equal(doneA.status, 'done')
  assert.equal(doneA.finished_at, startedAt + 500)

  for (const id of ['d-run-a', 'd-run-b']) {
    const row = rows.find(r => r.id === id)!
    assert.equal(row.status, 'interrupted')
    assert.ok(typeof row.finished_at === 'number' && row.finished_at >= startedAt)
  }

  const events = db.prepare("SELECT chat_id, payload FROM events WHERE type='delegate' ORDER BY seq").all() as {
    chat_id: string; payload: string
  }[]
  assert.deepEqual(events.map(e => [e.chat_id, JSON.parse(e.payload).id]).sort(), [
    [chatA.id, 'd-run-a'],
    [chatB.id, 'd-run-b']
  ].sort())
})

test('P0-4: closeSession(chatId) interrupts running delegates only for that chat', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const config = loadConfig({ COCKPIT_DATA_DIR: directory, COCKPIT_AUTH_MODE: 'local', COCKPIT_HOST: '127.0.0.1' })
  const { driver } = createSyntheticDriver()
  const queue = new Queue(db, hub, new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver }, config)
  t.after(async () => { await queue.close(); hub.close(); db.close() })

  const chatA = createChat(db, { owner: 'alice', title: 'Chat A', profileId: 'default' })
  const chatB = createChat(db, { owner: 'alice', title: 'Chat B', profileId: 'default' })

  const rA = queue.enqueue(chatA.id, chatA.owner, { text: 'start a', clientMessageId: 'a1', quote: null, attachments: [] })
  const rB = queue.enqueue(chatB.id, chatB.owner, { text: 'start b', clientMessageId: 'b1', quote: null, attachments: [] })
  await until(() => db.prepare('SELECT finished_at FROM queue_items WHERE ticket=?').get(rA.ticket)?.finished_at !== null)
  await until(() => db.prepare('SELECT finished_at FROM queue_items WHERE ticket=?').get(rB.ticket)?.finished_at !== null)

  assert.equal(queue.liveDelegates(chatA.id)?.size, 1)
  assert.equal(queue.liveDelegates(chatB.id)?.size, 1)

  // Restarting chatA triggers closeSession(chatA.id, worker).
  await queue.restart(chatA.id)

  const rowA = db.prepare('SELECT status, finished_at FROM delegates WHERE chat_id=?').get(chatA.id) as {
    status: string; finished_at: number | null
  }
  const rowB = db.prepare('SELECT status, finished_at FROM delegates WHERE chat_id=?').get(chatB.id) as {
    status: string; finished_at: number | null
  }
  assert.equal(rowA.status, 'interrupted')
  assert.ok(typeof rowA.finished_at === 'number' && rowA.finished_at > 0)
  assert.equal(queue.liveDelegates(chatA.id)?.size ?? 0, 0)

  // Chat B's delegate must remain running and untouched.
  assert.equal(rowB.status, 'running')
  assert.equal(rowB.finished_at, null)
  assert.equal(queue.liveDelegates(chatB.id)?.size, 1)
})
