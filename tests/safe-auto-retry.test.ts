import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AgyFailover } from '../src/core/agy-failover.js'
import { loadConfig } from '../src/core/config.js'
import { Hub } from '../src/core/hub.js'
import { Queue } from '../src/core/queue.js'
import type { Driver, DriverEvent, DriverSession, NativeSession, SessionSpec, TurnInput } from '../src/drivers/types.js'
import { Attachments } from '../src/storage/attachments.js'
import { openDb } from '../src/storage/db.js'
import { createChat, history } from '../src/storage/history.js'
import { scratch, until } from './helpers.mjs'

type AttemptBehavior = (ctx: {
  attempt: number
  emit: (event: Omit<DriverEvent, 'generation' | 'turnId'>) => void
  turn: TurnInput
}) => void

function syntheticDriver(behavior: AttemptBehavior) {
  let sendCount = 0
  let openCount = 0
  let closeCount = 0
  const calls: { attempt: number; turn: TurnInput; resume?: NativeSession }[] = []

  const driver: Driver = {
    async probe() {
      return {
        lifecycle: 'process-per-chat',
        resume: true,
        images: false,
        contextUsage: false,
        delegates: false,
        interruptTurn: true,
        nativeGoal: false,
        approvals: false
      }
    },
    async open(spec: SessionSpec, resume?: NativeSession) {
      openCount++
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
            } finally {
              controller.abort()
            }
          })()
        },
        async send(turn: TurnInput) {
          const attempt = ++sendCount
          calls.push({ attempt, turn, resume })
          const emit = (event: Omit<DriverEvent, 'generation' | 'turnId'>) => {
            if (closed) return
            emitter.emit('frame', { ...event, generation: spec.generation, turnId: turn.id })
          }
          setImmediate(() => {
            if (closed) return
            emit({ type: 'ready', nativeId: 'synthetic-native-1' })
            behavior({ attempt, emit, turn })
          })
        },
        async interrupt() {},
        async close() {
          if (closed) return
          closed = true
          closeCount++
          emitter.emit('end')
        }
      } as DriverSession
    }
  }

  return {
    driver,
    calls,
    stats: () => ({ sendCount, openCount, closeCount })
  }
}

async function setupFixture(t: TestContext, behavior: AttemptBehavior, autoRetryDelayMs?: number) {
  const { directory, clean } = await scratch()
  t.after(clean)
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, `
[profiles.default]
driver = "agy"
model = "gemini-4-neon-medium"
`)
  const config = loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_AGY_BIN: process.execPath
  })
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const mock = syntheticDriver(behavior)
  const failover = new AgyFailover(config, { AGY_FAILOVER_DISABLED: '1' })
  const queue = new Queue(
    db,
    hub,
    new Attachments(db, directory),
    { agy: mock.driver, codex: mock.driver, claude: mock.driver, 'openai-compat': mock.driver },
    config,
    undefined,
    autoRetryDelayMs === undefined ? undefined : { autoRetryDelayMs },
    failover
  )
  t.after(async () => {
    await queue.close()
    hub.close()
    db.close()
  })
  const chat = createChat(db, { owner: 'alice', title: 'Auto Retry', profileId: 'default' })
  const send = (text: string, clientMessageId = text) =>
    queue.enqueue(chat.id, chat.owner, { text, clientMessageId, attachments: [], quote: null })
  const finish = (ticket: string) =>
    until(() => db.prepare('SELECT attempt,outcome,status,retry_safe FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(ticket))
  const events = (type: string) =>
    db.prepare('SELECT payload FROM events WHERE chat_id=? AND type=? ORDER BY seq').all(chat.id, type)
      .map(row => JSON.parse(String(row.payload)))
  return { db, chat, queue, send, finish, events, mock }
}

test('auto-retries once on safe failure (0 tools) and completes without duplicating user message', async t => {
  const logs: string[] = []
  const origInfo = console.info
  console.info = (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }
  t.after(() => { console.info = origInfo })

  const { db, chat, send, finish, events, mock } = await setupFixture(t, ({ attempt, emit }) => {
    if (attempt === 1) {
      emit({ type: 'turnEnd', outcome: 'failed', text: '', safeToRetry: true, toolSteps: 0 })
      return
    }
    emit({ type: 'accepted', nativeId: 'turn-2' })
    emit({ type: 'turnEnd', outcome: 'completed', text: 'Готово со второй попытки', safeToRetry: false, toolSteps: 0 })
  }, 20)

  const receipt = send('проверь статус', 'safe-retry-1')
  const done = await finish(receipt.ticket)

  assert.equal(done.outcome, 'completed')
  assert.equal(done.status, 'delivered')
  assert.ok(Number(done.attempt) >= 2)
  assert.equal(mock.calls.length, 2)
  assert.equal(mock.stats().closeCount, 1)
  assert.equal(mock.stats().openCount, 2)

  const page = history(db, chat.id, 20)
  const users = page.messages.filter(m => m.role === 'user')
  const assistants = page.messages.filter(m => m.role === 'assistant')
  assert.equal(users.length, 1)
  assert.equal(assistants.length, 1)
  assert.equal(assistants[0].text, 'Готово со второй попытки')

  const progressActions = events('progress').filter(Boolean).map(p => p.action)
  assert.ok(progressActions.includes('Повтор после сбоя…'), `expected retry progress, got: ${JSON.stringify(progressActions)}`)
  assert.ok(logs.some(line => line.includes(`[auto-retry] chat=${chat.id} ticket=${receipt.ticket} attempt=2`)))
})

test('does not auto-retry when failure happens after tool execution (retrySafe=false)', async t => {
  const { chat, db, send, finish, mock } = await setupFixture(t, ({ emit }) => {
    emit({ type: 'toolStep', action: 'Выполняю команду…', stepCount: 1, activeToolCount: 1, step: { id: '1', kind: 'tool_use', label: 'Bash' } })
    emit({ type: 'turnEnd', outcome: 'failed', text: '', safeToRetry: false, toolSteps: 1 })
  }, 20)

  const receipt = send('запусти скрипт', 'unsafe-after-tool')
  const done = await finish(receipt.ticket)

  assert.equal(done.outcome, 'failed')
  assert.equal(done.status, 'uncertain')
  assert.equal(done.attempt, 1)
  assert.equal(mock.calls.length, 1)

  const page = history(db, chat.id, 20)
  assert.equal(page.messages[0].receipt?.retryRequiresConfirmation, true)
})

test('stops after 1 auto-retry when two consecutive attempts fail with retrySafe=true', async t => {
  const { send, finish, mock } = await setupFixture(t, ({ emit }) => {
    emit({ type: 'turnEnd', outcome: 'failed', text: '', safeToRetry: true, toolSteps: 0 })
  }, 20)

  const receipt = send('постоянный обрыв', 'double-fail')
  const done = await finish(receipt.ticket)

  assert.equal(done.outcome, 'failed')
  assert.equal(done.attempt, 2)
  assert.equal(mock.calls.length, 2)
})

test('manual stop() during auto-retry delay cancels retry and finishes turn as interrupted', async t => {
  const { queue, chat, send, finish, mock } = await setupFixture(t, ({ emit }) => {
    emit({ type: 'turnEnd', outcome: 'failed', text: '', safeToRetry: true, toolSteps: 0 })
  }, 5000)

  const receipt = send('прерви во время паузы', 'stop-during-retry')
  await until(() => queue.progress(chat.id)?.action === 'Повтор после сбоя…')

  const startedStopAt = Date.now()
  const stopped = await queue.stop(chat.id, receipt.ticket)
  assert.equal(stopped, true)

  const done = await finish(receipt.ticket)
  const elapsedMs = Date.now() - startedStopAt

  assert.equal(done.outcome, 'interrupted')
  assert.equal(done.attempt, 1)
  assert.equal(mock.calls.length, 1)
  assert.ok(elapsedMs < 1500, `stop during retry pause should cancel immediately, took ${elapsedMs}ms`)
})

test('reads COCKPIT_AUTO_RETRY_DELAY_MS from environment when option is not passed', async t => {
  const prev = process.env.COCKPIT_AUTO_RETRY_DELAY_MS
  process.env.COCKPIT_AUTO_RETRY_DELAY_MS = '15'
  t.after(() => {
    if (prev === undefined) delete process.env.COCKPIT_AUTO_RETRY_DELAY_MS
    else process.env.COCKPIT_AUTO_RETRY_DELAY_MS = prev
  })

  const { send, finish, mock } = await setupFixture(t, ({ attempt, emit }) => {
    if (attempt === 1) {
      emit({ type: 'turnEnd', outcome: 'failed', text: '', safeToRetry: true, toolSteps: 0 })
      return
    }
    emit({ type: 'accepted', nativeId: 'turn-env' })
    emit({ type: 'turnEnd', outcome: 'completed', text: 'ok via env', safeToRetry: false, toolSteps: 0 })
  })

  const startedAt = Date.now()
  const receipt = send('проверка env', 'env-delay')
  const done = await finish(receipt.ticket)

  assert.equal(done.outcome, 'completed')
  assert.equal(done.attempt, 2)
  assert.equal(mock.calls.length, 2)
  assert.ok(Date.now() - startedAt < 1500, 'should use COCKPIT_AUTO_RETRY_DELAY_MS instead of 3000ms default')
})
