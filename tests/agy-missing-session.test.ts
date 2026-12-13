import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AgyFailover, isAccountBannedMessage, isQuotaFailureMessage } from '../src/core/agy-failover.js'
import { loadConfig } from '../src/core/config.js'
import { Hub } from '../src/core/hub.js'
import { Queue } from '../src/core/queue.js'
import { AgyDriver, agyCapabilities, isMissingSessionMessage } from '../src/drivers/agy.js'
import type { Driver, DriverEvent, DriverSession, NativeSession, SessionSpec, TurnInput } from '../src/drivers/types.js'
import { Attachments } from '../src/storage/attachments.js'
import { openDb } from '../src/storage/db.js'
import { createChat } from '../src/storage/history.js'
import { scratch, until } from './helpers.mjs'

test('isMissingSessionMessage recognizes missing conversation errors without overlapping quota or ban', () => {
  const missingCases = [
    'Print mode: conversation "abc-123-def" not found',
    "conversation 'conv_42' not found",
    'conversation 9f2a-1b not found',
    'Error: conversation not found'
  ]
  for (const text of missingCases) {
    assert.equal(isMissingSessionMessage(text), true, text)
    assert.equal(isQuotaFailureMessage(text), false, `should not match quota: ${text}`)
    assert.equal(isAccountBannedMessage(text), false, `should not match ban: ${text}`)
  }

  const unrelatedCases = [
    'HTTP 429: too many requests',
    'RESOURCE_EXHAUSTED: quota exceeded',
    'PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service.',
    'File not found',
    'обычный ответ модели'
  ]
  for (const text of unrelatedCases) {
    assert.equal(isMissingSessionMessage(text), false, text)
  }
})

async function createBaseConfig(t: TestContext, binary: string) {
  const { directory, clean } = await scratch()
  t.after(clean)
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, `
[profiles.default]
driver = "agy"
model = "gemini-4-neon-medium"
env = { HOME = ${JSON.stringify(join(directory, 'home-igom'))} }
`)
  const config = loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_AGY_BIN: binary
  })
  return { config, directory }
}

test('queue rotates broken native_id segment with carry_text and retries once via AgyDriver', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const log = join(directory, 'invocations.ndjson')
  const binary = join(directory, 'agy.mjs')
  await writeFile(binary, `#!${process.execPath}
import { appendFileSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
const convIdx = args.indexOf('--conversation')
const convId = convIdx >= 0 ? args[convIdx + 1] : null
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ phase: 'spawn', convId, args }) + '\\n')
if (convId === 'stale-conv-id') {
  writeSync(2, 'Print mode: conversation "stale-conv-id" not found\\n')
  process.exit(1)
}
const emit = frame => console.log(JSON.stringify(frame))
emit({ event: 'init', conversation_id: 'fresh-conv-id', init: { model: 'gemini-4-neon-medium' } })
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ phase: 'turn', convId, text, args }) + '\\n')
  emit({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index: 1 } })
  emit({ event: 'result', result: { status: 'SUCCESS', response: 'recovered answer' } })
}
`, { mode: 0o700 })

  const { config } = await createBaseConfig(t, binary)
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const driver = new AgyDriver(binary)
  const failover = new AgyFailover(config, { AGY_FAILOVER_DISABLED: '1' })
  const queue = new Queue(db, hub, new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver }, config, undefined, undefined, failover)
  t.after(async () => { await queue.close(); hub.close(); db.close() })

  const chat = createChat(db, { owner: 'alice', title: 'Stale Session', profileId: 'default' })
  const oldSegId = Number(db.prepare(`INSERT INTO session_segments(chat_id,profile_id,driver,selected_model,native_id,created_at,writable)
    VALUES (?,?,?,?,?,?,1)`).run(chat.id, 'default', 'agy', 'gemini-4-neon-medium', 'stale-conv-id', Date.now() - 2000).lastInsertRowid)
  db.prepare(`INSERT INTO messages(id,chat_id,segment_id,author,role,text,created_at,sender_kind,sender_label)
    VALUES ('m1',?,?,'alice','user','remember secret token alpha-42',?,'human','Alice')`).run(chat.id, oldSegId, Date.now() - 1500)
  db.prepare(`INSERT INTO messages(id,chat_id,segment_id,role,text,created_at,sender_kind,sender_label)
    VALUES ('m2',?,?,'assistant','Got it, token alpha-42 saved.',?,'agent','Агент')`).run(chat.id, oldSegId, Date.now() - 1000)

  const receipt = queue.enqueue(chat.id, chat.owner, {
    text: 'what was the token?',
    clientMessageId: 'msg-after-home-switch',
    attachments: [],
    quote: null
  })

  const done = await until(() =>
    db.prepare('SELECT attempt,outcome,status,retry_safe FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(receipt.ticket)
  )
  assert.equal(done.attempt, 2)
  assert.equal(done.status, 'delivered')
  assert.equal(done.outcome, 'completed')

  const segments = db.prepare('SELECT id,profile_id,driver,selected_model,native_id,writable,carry_text,carry_sent FROM session_segments WHERE chat_id=? ORDER BY id').all(chat.id)
  assert.equal(segments.length, 2)
  assert.equal(segments[0].writable, 0)
  assert.equal(segments[0].native_id, 'stale-conv-id')
  assert.equal(segments[1].writable, 1)
  assert.equal(segments[1].profile_id, 'default')
  assert.equal(segments[1].driver, 'agy')
  assert.equal(segments[1].selected_model, 'gemini-4-neon-medium')
  assert.equal(segments[1].native_id, 'fresh-conv-id')
  assert.equal(segments[1].carry_sent, 1)
  assert.match(String(segments[1].carry_text), /alpha-42/)

  const events = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { phase: string; convId: string | null; text?: string; args: string[] })
  const spawns = events.filter(e => e.phase === 'spawn')
  assert.deepEqual(spawns.map(s => s.convId), ['stale-conv-id', null])
  const turn = events.find(e => e.phase === 'turn')
  assert.ok(turn)
  assert.equal(turn.convId, null)
  assert.match(turn.text ?? '', /alpha-42/)
  assert.match(turn.text ?? '', /what was the token\?/)

  const answers = db.prepare("SELECT text,segment_id FROM messages WHERE chat_id=? AND role='assistant' ORDER BY row_id").all(chat.id)
  assert.equal(answers.length, 2)
  assert.equal(answers[1].text, 'recovered answer')
  assert.equal(answers[1].segment_id, segments[1].id)
})

function mockMissingSessionDriver(options: { acceptBeforeFail: boolean }) {
  const calls: { resume?: NativeSession; turn: TurnInput }[] = []
  const driver: Driver = {
    async probe() { return agyCapabilities },
    async open(spec: SessionSpec, resume?: NativeSession): Promise<DriverSession> {
      const emitter = new EventEmitter()
      let closed = false
      return {
        get events() {
          const controller = new AbortController()
          return (async function* () {
            try {
              for await (const [event] of on(emitter, 'frame', { close: ['end'], signal: controller.signal })) {
                yield event as DriverEvent
              }
            } finally { controller.abort() }
          })()
        },
        async send(turn: TurnInput) {
          calls.push({ resume, turn })
          setImmediate(() => {
            if (closed) return
            if (options.acceptBeforeFail) {
              emitter.emit('frame', { generation: spec.generation, turnId: turn.id, type: 'accepted', nativeId: 'n:1' })
            }
            emitter.emit('frame', {
              generation: spec.generation,
              turnId: turn.id,
              type: 'turnEnd',
              outcome: 'failed',
              text: '',
              safeToRetry: !options.acceptBeforeFail,
              quotaExhausted: false,
              failureKind: 'missing_session',
              toolSteps: 0
            })
          })
        },
        async interrupt() {},
        async close() {
          closed = true
          emitter.emit('end')
        }
      } as DriverSession
    }
  }
  return { driver, calls }
}

test('queue guards against infinite loop when retry also returns missing_session', async t => {
  const { config, directory } = await createBaseConfig(t, process.execPath)
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const { driver, calls } = mockMissingSessionDriver({ acceptBeforeFail: false })
  const failover = new AgyFailover(config, { AGY_FAILOVER_DISABLED: '1' })
  const queue = new Queue(db, hub, new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver }, config, undefined, undefined, failover)
  t.after(async () => { await queue.close(); hub.close(); db.close() })

  const chat = createChat(db, { owner: 'alice', title: 'Loop Guard', profileId: 'default' })
  db.prepare(`INSERT INTO session_segments(chat_id,profile_id,driver,selected_model,native_id,created_at,writable)
    VALUES (?,?,?,?,?,?,1)`).run(chat.id, 'default', 'agy', 'gemini-4-neon-medium', 'stale-loop-id', Date.now() - 1000)

  const receipt = queue.enqueue(chat.id, chat.owner, {
    text: 'hello',
    clientMessageId: 'loop-guard-1',
    attachments: [],
    quote: null
  })

  const done = await until(() =>
    db.prepare('SELECT attempt,outcome,status FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(receipt.ticket)
  )
  assert.equal(calls.length, 2)
  assert.equal(calls[0].resume?.id, 'stale-loop-id')
  assert.equal(calls[1].resume, undefined)
  assert.equal(done.attempt, 2)
  assert.equal(done.status, 'uncertain')
  assert.equal(done.outcome, 'failed')

  const segments = db.prepare('SELECT native_id,writable FROM session_segments WHERE chat_id=? ORDER BY id').all(chat.id)
  assert.deepEqual(segments.map(s => [s.native_id, s.writable]), [['stale-loop-id', 0], [null, 1]])
})

test('queue does not auto-retry missing_session after accepted=true', async t => {
  const { config, directory } = await createBaseConfig(t, process.execPath)
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const { driver, calls } = mockMissingSessionDriver({ acceptBeforeFail: true })
  const failover = new AgyFailover(config, { AGY_FAILOVER_DISABLED: '1' })
  const queue = new Queue(db, hub, new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver }, config, undefined, undefined, failover)
  t.after(async () => { await queue.close(); hub.close(); db.close() })

  const chat = createChat(db, { owner: 'alice', title: 'Accepted Guard', profileId: 'default' })
  db.prepare(`INSERT INTO session_segments(chat_id,profile_id,driver,selected_model,native_id,created_at,writable)
    VALUES (?,?,?,?,?,?,1)`).run(chat.id, 'default', 'agy', 'gemini-4-neon-medium', 'accepted-conv-id', Date.now() - 1000)

  const receipt = queue.enqueue(chat.id, chat.owner, {
    text: 'already accepted',
    clientMessageId: 'accepted-guard-1',
    attachments: [],
    quote: null
  })

  const done = await until(() =>
    db.prepare('SELECT attempt,outcome,status FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(receipt.ticket)
  )
  assert.equal(calls.length, 1)
  assert.equal(done.attempt, 1)
  assert.equal(done.status, 'delivered')
  assert.equal(done.outcome, 'failed')

  const segments = db.prepare('SELECT native_id,writable FROM session_segments WHERE chat_id=? ORDER BY id').all(chat.id)
  assert.deepEqual(segments.map(s => [s.native_id, s.writable]), [['accepted-conv-id', 1]])
})
