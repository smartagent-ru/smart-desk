import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AgyFailover } from '../src/core/agy-failover.js'
import { loadConfig } from '../src/core/config.js'
import { Hub } from '../src/core/hub.js'
import { Queue } from '../src/core/queue.js'
import { CodexDriver, codexCapabilities } from '../src/drivers/codex.js'
import type { Driver, DriverEvent, DriverSession, SessionSpec, TurnInput } from '../src/drivers/types.js'
import { Attachments } from '../src/storage/attachments.js'
import { openDb } from '../src/storage/db.js'
import { allLastTurnIssues, createChat, history, lastTurnIssue } from '../src/storage/history.js'
import { scratch, until } from './helpers.mjs'

const fakeCodexPath = resolve('tests/fixtures/fake-codex.mjs')

type ControlledTurn = {
  turn: TurnInput
  nativeId: string
  emit: (event: Omit<DriverEvent, 'generation' | 'turnId'>) => void
  interrupted: boolean
}

function controlledDriver(options: {
  supportsSteer?: boolean
  steerFails?: boolean
  onTurn?: (ctx: ControlledTurn) => void
  onInterrupt?: (ctx: ControlledTurn) => void
} = {}) {
  let turnSeq = 0
  const turns: ControlledTurn[] = []
  const steerCalls: { turnId: string; turn: TurnInput }[] = []
  const interruptCalls: string[] = []
  let activeTurn: ControlledTurn | undefined

  const driver: Driver = {
    async probe() {
      return {
        lifecycle: 'process-per-chat',
        resume: true,
        images: false,
        contextUsage: false,
        delegates: false,
        interruptTurn: true,
        steerTurn: Boolean(options.supportsSteer),
        nativeGoal: false,
        approvals: false
      }
    },
    async open(spec: SessionSpec) {
      const emitter = new EventEmitter()
      let closed = false
      const emitRaw = (turnId: string, event: Omit<DriverEvent, 'generation' | 'turnId'>) => {
        if (closed) return
        emitter.emit('frame', { ...event, generation: spec.generation, turnId })
      }
      const session: DriverSession = {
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
          const nativeId = `native-turn-${++turnSeq}`
          const ctx: ControlledTurn = {
            turn,
            nativeId,
            emit: event => emitRaw(turn.id, event),
            interrupted: false
          }
          turns.push(ctx)
          activeTurn = ctx
          setImmediate(() => {
            if (closed) return
            ctx.emit({ type: 'ready', nativeId: 'synthetic-session-1' })
            ctx.emit({ type: 'accepted', nativeId })
            options.onTurn?.(ctx)
          })
        },
        async interrupt(turnId: string) {
          interruptCalls.push(turnId)
          if (activeTurn && activeTurn.turn.id === turnId) {
            activeTurn.interrupted = true
            const target = activeTurn
            setImmediate(() => {
              if (options.onInterrupt) options.onInterrupt(target)
              else target.emit({ type: 'turnEnd', outcome: 'interrupted', text: '', safeToRetry: false })
            })
          }
        },
        async close() {
          if (closed) return
          closed = true
          emitter.emit('end')
        }
      }
      if (options.supportsSteer) {
        session.steer = async (turnId: string, turn: TurnInput) => {
          steerCalls.push({ turnId, turn })
          if (options.steerFails) throw new Error('Codex request failed (turn/steer)')
        }
      }
      return session
    }
  }

  return {
    driver,
    turns,
    steerCalls,
    interruptCalls,
    active: () => activeTurn
  }
}

async function setupQueue(t: TestContext, driverName: 'codex' | 'agy' | 'claude', driver: Driver) {
  const { directory, clean } = await scratch()
  t.after(clean)
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, `
[profiles.default]
driver = "${driverName}"
model = "test-model"
`)
  const config = loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_AGY_BIN: process.execPath
  })
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const failover = new AgyFailover(config, { AGY_FAILOVER_DISABLED: '1' })
  const queue = new Queue(
    db,
    hub,
    new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver },
    config,
    undefined,
    { autoRetryDelayMs: 10 },
    failover
  )
  t.after(async () => {
    await queue.close()
    hub.close()
    db.close()
  })
  const chat = createChat(db, { owner: 'alice', title: 'Urgent Test', profileId: 'default' })
  const finish = (ticket: string) =>
    until(() => db.prepare('SELECT ticket,status,outcome,started_at,finished_at,native_id,attempt FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(ticket))
  const events = (type: string) =>
    db.prepare('SELECT payload FROM events WHERE chat_id=? AND type=? ORDER BY seq').all(chat.id, type)
      .map(row => JSON.parse(String(row.payload)))
  return { db, chat, queue, finish, events, directory }
}

test('steer-capable driver delivers urgent message via session.steer without interrupting active turn', async t => {
  const mock = controlledDriver({ supportsSteer: true })
  const { db, chat, queue, finish, events } = await setupQueue(t, 'codex', mock.driver)

  const first = queue.enqueue(chat.id, chat.owner, {
    text: 'долгая задача',
    clientMessageId: 'turn-1',
    attachments: [],
    quote: null
  })

  await until(() => mock.turns.length === 1 && db.prepare('SELECT native_id FROM queue_items WHERE ticket=?').get(first.ticket)?.native_id)

  const urgent = queue.enqueue(chat.id, chat.owner, {
    text: 'срочное уточнение',
    clientMessageId: 'urgent-1',
    attachments: [],
    quote: null,
    urgent: true
  })

  const urgentDone = await finish(urgent.ticket)
  assert.equal(urgentDone.status, 'delivered')
  assert.equal(urgentDone.outcome, 'completed')
  assert.equal(urgentDone.native_id, 'native-turn-1')
  assert.equal(mock.steerCalls.length, 1)
  assert.equal(mock.steerCalls[0].turnId, 'native-turn-1')
  assert.equal(mock.steerCalls[0].turn.text, 'срочное уточнение')
  assert.equal(mock.interruptCalls.length, 0)
  assert.equal(queue.snapshot(chat.id, chat.owner).items.length, 0)
  assert.ok(events('queue').length >= 1, 'expected queue event after native steer')

  // Complete the first turn normally and verify no second send was triggered.
  mock.turns[0].emit({ type: 'turnEnd', outcome: 'completed', text: 'Готово с учётом уточнения', safeToRetry: false })
  const firstDone = await finish(first.ticket)
  assert.equal(firstDone.status, 'delivered')
  assert.equal(firstDone.outcome, 'completed')
  assert.equal(mock.turns.length, 1)
  assert.equal(lastTurnIssue(db, chat.id), null)
})

test('CodexDriver sends native turn/steer RPC via fake-codex', async t => {
  assert.equal(codexCapabilities.steerTurn, true)
  const { directory, clean } = await scratch()
  t.after(clean)
  const logPath = join(directory, 'codex.log')
  const configPath = join(directory, 'codex.toml')
  await writeFile(configPath, `
[profiles.codex]
driver = "codex"
model = "fixture-codex"
[profiles.codex.env]
FAKE_CODEX_LOG = "${logPath}"
`)
  const config = loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_CODEX_BIN: fakeCodexPath
  })
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const codexDriver = new CodexDriver(fakeCodexPath, directory)
  const failover = new AgyFailover(config, { AGY_FAILOVER_DISABLED: '1' })
  const queue = new Queue(
    db,
    hub,
    new Attachments(db, directory),
    { agy: codexDriver, codex: codexDriver, claude: codexDriver, 'openai-compat': codexDriver },
    config,
    undefined,
    { autoRetryDelayMs: 10 },
    failover
  )
  t.after(async () => {
    await queue.close()
    hub.close()
    db.close()
  })

  const chat = createChat(db, { owner: 'alice', title: 'Codex Steer', profileId: 'codex' })
  // 'interrupt' in fake-codex keeps the turn open until interrupted or steered with 'finish'.
  const first = queue.enqueue(chat.id, chat.owner, {
    text: 'interrupt',
    clientMessageId: 'codex-1',
    attachments: [],
    quote: null
  })
  const firstNative = await until(() => db.prepare('SELECT native_id FROM queue_items WHERE ticket=?').get(first.ticket)?.native_id)

  const urgent = queue.enqueue(chat.id, chat.owner, {
    text: 'finish',
    clientMessageId: 'codex-urgent-1',
    attachments: [],
    quote: null,
    urgent: true
  })

  const urgentDone = await until(() => db.prepare('SELECT status,outcome,native_id FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(urgent.ticket))
  assert.equal(urgentDone.status, 'delivered')
  assert.equal(urgentDone.outcome, 'completed')
  assert.equal(urgentDone.native_id, firstNative)

  const firstDone = await until(() => db.prepare('SELECT status,outcome FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(first.ticket))
  assert.equal(firstDone.status, 'delivered')
  assert.equal(firstDone.outcome, 'completed')

  const frames = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const steerFrame = frames.find(f => f.method === 'turn/steer')
  assert.ok(steerFrame, 'expected turn/steer RPC frame in fake-codex log')
  assert.equal(steerFrame.params.expectedTurnId, firstNative)
  assert.equal(steerFrame.params.input?.[0]?.text, 'finish')
  assert.equal(frames.filter(f => f.method === 'turn/interrupt').length, 0)
})

test('falls back to preemption when session.steer throws an error', async t => {
  const mock = controlledDriver({
    supportsSteer: true,
    steerFails: true,
    onTurn(ctx) {
      if (ctx.turn.text === 'срочно после сбоя steer') {
        ctx.emit({ type: 'turnEnd', outcome: 'completed', text: 'Срочно выполнено через fallback', safeToRetry: false })
      }
    }
  })
  const { db, chat, queue, finish } = await setupQueue(t, 'codex', mock.driver)

  const first = queue.enqueue(chat.id, chat.owner, {
    text: 'первый ход',
    clientMessageId: 'fb-1',
    attachments: [],
    quote: null
  })
  await until(() => mock.turns.length === 1 && db.prepare('SELECT native_id FROM queue_items WHERE ticket=?').get(first.ticket)?.native_id)

  const urgent = queue.enqueue(chat.id, chat.owner, {
    text: 'срочно после сбоя steer',
    clientMessageId: 'fb-urgent',
    attachments: [],
    quote: null,
    urgent: true
  })

  const firstDone = await finish(first.ticket)
  const urgentDone = await finish(urgent.ticket)

  assert.equal(mock.steerCalls.length, 1)
  assert.equal(mock.interruptCalls.length, 1)
  assert.equal(firstDone.outcome, 'interrupted')
  assert.equal(urgentDone.status, 'delivered')
  assert.equal(urgentDone.outcome, 'completed')
  assert.equal(lastTurnIssue(db, chat.id), null)
})

test('preempts long turn on agy without red error, preserves partial output, and immediately runs urgent turn', async t => {
  const mock = controlledDriver({
    supportsSteer: false,
    onTurn(ctx) {
      if (ctx.turn.text === 'долгий ход agy') {
        ctx.emit({ type: 'toolStep', action: 'Читаю файлы…', stepCount: 1, activeToolCount: 1, step: { id: 's1', kind: 'tool_use', label: 'Read' } })
        ctx.emit({ type: 'textDelta', text: 'Промежуточный прогресс до прерывания' })
        return
      }
      if (ctx.turn.text === 'срочная команда') {
        ctx.emit({ type: 'turnEnd', outcome: 'completed', text: 'Ответ на срочную команду', safeToRetry: false })
      }
    },
    onInterrupt(ctx) {
      // Simulate a driver returning empty text on interrupt; accumulated delta should still be saved.
      ctx.emit({ type: 'turnEnd', outcome: 'interrupted', text: '', safeToRetry: false })
    }
  })
  const { db, chat, queue, finish, events } = await setupQueue(t, 'agy', mock.driver)

  const longTurn = queue.enqueue(chat.id, chat.owner, {
    text: 'долгий ход agy',
    clientMessageId: 'agy-long',
    attachments: [],
    quote: null
  })

  await until(() => mock.turns.length === 1 && events('progress').some(p => p?.action === 'Пишет ответ…'))

  const urgent = queue.enqueue(chat.id, chat.owner, {
    text: 'срочная команда',
    clientMessageId: 'agy-urgent',
    attachments: [],
    quote: null,
    urgent: true
  })

  const longDone = await finish(longTurn.ticket)
  const urgentDone = await finish(urgent.ticket)

  assert.equal(mock.interruptCalls.length, 1)
  assert.equal(longDone.outcome, 'interrupted')
  assert.equal(longDone.attempt, 1, 'preempted turn must not trigger auto-retry')
  assert.equal(urgentDone.status, 'delivered')
  assert.equal(urgentDone.outcome, 'completed')
  assert.equal(lastTurnIssue(db, chat.id), null)
  assert.equal(allLastTurnIssues(db).get(chat.id), undefined)

  const progressActions = events('progress').filter(Boolean).map(p => p.action)
  assert.ok(progressActions.includes('Прерываю ход для срочного сообщения…'))

  const messages = history(db, chat.id, 20).messages
  const assistants = messages.filter(m => m.role === 'assistant')
  assert.equal(assistants.length, 2)
  assert.equal(assistants[0].text, 'Промежуточный прогресс до прерывания')
  assert.equal(assistants[0].toolSteps?.length, 1)
  assert.equal(assistants[1].text, 'Ответ на срочную команду')
})

test('prevents cascading preemption: second urgent does not preempt active urgent turn, and system/script urgent does not preempt', async t => {
  const mock = controlledDriver({ supportsSteer: false })
  const { db, chat, queue, finish } = await setupQueue(t, 'agy', mock.driver)

  // 1) Normal turn is active; system/script urgent must NOT preempt it.
  const normal = queue.enqueue(chat.id, chat.owner, {
    text: 'обычный ход',
    clientMessageId: 'cascade-normal',
    attachments: [],
    quote: null
  })
  await until(() => mock.turns.length === 1)

  const sysUrgent = queue.enqueue(chat.id, 'system', {
    text: 'авто-восстановление',
    clientMessageId: 'cascade-sys',
    attachments: [],
    quote: null,
    urgent: true
  })
  const scriptUrgent = queue.enqueue(chat.id, chat.owner, {
    text: 'системное сообщение скрипта',
    clientMessageId: 'cascade-script',
    attachments: [],
    quote: null,
    urgent: true,
    attribution: { senderKind: 'script', senderLabel: 'Восстановление после рестарта' }
  })

  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(mock.interruptCalls.length, 0, 'system/script urgent must not preempt active turn')
  assert.equal(queue.snapshot(chat.id, chat.owner, true).items.length, 2)

  // Finish normal turn -> sysUrgent runs next (as urgent=1).
  mock.turns[0].emit({ type: 'turnEnd', outcome: 'completed', text: 'Обычный завершён', safeToRetry: false })
  await finish(normal.ticket)
  await until(() => mock.turns.length === 2)
  assert.equal(mock.turns[1].turn.text, 'авто-восстановление')

  // 2) While urgent turn is active, another user urgent must NOT preempt it.
  const userUrgent2 = queue.enqueue(chat.id, chat.owner, {
    text: 'второе срочное от пользователя',
    clientMessageId: 'cascade-user-2',
    attachments: [],
    quote: null,
    urgent: true
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(mock.interruptCalls.length, 0, 'second urgent must not preempt an already-running urgent turn')

  // Finish remaining turns cleanly.
  mock.turns[1].emit({ type: 'turnEnd', outcome: 'completed', text: 'sys done', safeToRetry: false })
  await finish(sysUrgent.ticket)
  await until(() => mock.turns.length === 3)
  mock.turns[2].emit({ type: 'turnEnd', outcome: 'completed', text: 'script done', safeToRetry: false })
  await finish(scriptUrgent.ticket)
  await until(() => mock.turns.length === 4)
  mock.turns[3].emit({ type: 'turnEnd', outcome: 'completed', text: 'user urgent 2 done', safeToRetry: false })
  const done2 = await finish(userUrgent2.ticket)
  assert.equal(done2.outcome, 'completed')
  assert.equal(lastTurnIssue(db, chat.id), null)
})
