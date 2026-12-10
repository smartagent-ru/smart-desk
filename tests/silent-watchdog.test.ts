import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadConfig, type DriverName } from '../src/core/config.js'
import { Hub } from '../src/core/hub.js'
import { Queue } from '../src/core/queue.js'
import type { ProbeTarget } from '../src/core/process-probe.js'
import type { Driver, DriverEvent, DriverSession, SessionSpec, TurnInput } from '../src/drivers/types.js'
import type { ProcessProbe } from '../src/shared/protocol.js'
import { Attachments } from '../src/storage/attachments.js'
import { openDb } from '../src/storage/db.js'
import { createChat } from '../src/storage/history.js'
import { scratch, until } from './helpers.mjs'

class HangingDriver implements Driver {
  readonly sent: TurnInput[] = []
  readonly interrupted: string[] = []
  private pushEvent?: (event: DriverEvent) => void
  private generation = 0
  private closed = false

  async probe() {
    return {
      lifecycle: 'process-per-chat' as const,
      resume: false,
      images: false,
      contextUsage: false,
      delegates: false,
      interruptTurn: true,
      nativeGoal: false,
      approvals: false
    }
  }

  completeTurn(turnId: string, text = 'done') {
    this.pushEvent?.({ generation: this.generation, turnId, type: 'turnEnd', outcome: 'completed', text, safeToRetry: false })
  }

  async open(spec: SessionSpec): Promise<DriverSession> {
    this.generation = spec.generation
    this.closed = false
    const queue: DriverEvent[] = []
    let notify: (() => void) | undefined
    const emit = (event: DriverEvent) => {
      queue.push(event)
      notify?.()
      notify = undefined
    }
    this.pushEvent = emit
    emit({ generation: spec.generation, type: 'ready' })

    const events: AsyncIterable<DriverEvent> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          while (!queue.length && !this.closed) {
            await new Promise<void>(resolve => { notify = resolve })
          }
          const value = queue.shift()
          return value ? { value, done: false } : { value: undefined, done: true }
        }
      })
    }

    return {
      events,
      processInfo: () => ({ pid: process.pid, nativeId: 'fake-native-1' }),
      send: async (turn: TurnInput) => {
        this.sent.push(turn)
        emit({ generation: spec.generation, turnId: turn.id, type: 'accepted' })
      },
      interrupt: async (turnId: string) => {
        this.interrupted.push(turnId)
        emit({ generation: spec.generation, turnId, type: 'turnEnd', outcome: 'interrupted', text: '', safeToRetry: false })
      },
      close: async () => {
        this.closed = true
        notify?.()
      }
    }
  }
}

async function setupQueue(
  t: TestContext,
  options: { silentCommandTimeoutMs: number; probe: (target: ProbeTarget) => Promise<ProcessProbe>; intervalMs?: number }
) {
  const { directory, clean } = await scratch()
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, '')
  const config = loadConfig({ COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory })
  const db = openDb(directory)
  const hub = new Hub(db)
  const files = new Attachments(db, directory)
  const driver = new HangingDriver()
  const drivers: Record<DriverName, Driver> = {
    agy: driver,
    codex: driver,
    claude: driver,
    'openai-compat': driver
  }
  const chat = createChat(db, { id: 'watchdog-chat', owner: 'alice', title: 'Watchdog Test', profileId: 'default' })
  const queue = new Queue(db, hub, files, drivers, config, undefined, {
    silentCommandTimeoutMs: options.silentCommandTimeoutMs,
    probe: options.probe,
    intervalMs: options.intervalMs ?? 15
  })
  t.after(async () => {
    await queue.close()
    hub.close()
    db.close()
    await clean()
  })
  return { db, queue, driver, chat }
}

function makeProbe(overrides: Partial<ProcessProbe> = {}): ProcessProbe {
  const now = Date.now()
  return {
    state: 'quiet',
    pid: process.pid,
    childCount: 1,
    leafCommand: 'docker exec hung-cmd',
    cpuTicks: 0,
    ioBytes: 0,
    lastChangeAt: now - 5000,
    outputLine: null,
    outputUpdatedAt: null,
    checkedAt: now,
    ...overrides
  }
}

test('config parses silent_command_timeout_min with default 20 and validates 0..1440', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)

  const defaultPath = join(directory, 'default.toml')
  await writeFile(defaultPath, '')
  assert.equal(loadConfig({ COCKPIT_CONFIG: defaultPath }).silentCommandTimeoutMs, 20 * 60_000)

  const disabledPath = join(directory, 'disabled.toml')
  await writeFile(disabledPath, '[server]\nsilent_command_timeout_min = 0\n')
  assert.equal(loadConfig({ COCKPIT_CONFIG: disabledPath }).silentCommandTimeoutMs, 0)

  const customPath = join(directory, 'custom.toml')
  await writeFile(customPath, '[server]\nsilent_command_timeout_min = 45\n')
  assert.equal(loadConfig({ COCKPIT_CONFIG: customPath }).silentCommandTimeoutMs, 45 * 60_000)

  const invalidPath = join(directory, 'invalid.toml')
  await writeFile(invalidPath, '[server]\nsilent_command_timeout_min = 1441\n')
  assert.throws(() => loadConfig({ COCKPIT_CONFIG: invalidPath }))
})

test('watchdog does not interrupt when probe.state is active', async t => {
  let probeCalls = 0
  const { queue, driver, chat } = await setupQueue(t, {
    silentCommandTimeoutMs: 50,
    intervalMs: 15,
    probe: async () => {
      probeCalls++
      return makeProbe({ state: 'active', lastChangeAt: Date.now() })
    }
  })

  queue.enqueue(chat.id, 'alice', { clientMessageId: 'active-1', text: 'long active task', attachments: [], quote: null })
  await until(() => driver.sent.length === 1)
  await until(() => probeCalls >= 2)
  await sleep(80)

  assert.equal(driver.interrupted.length, 0)
  assert.equal(driver.sent.length, 1)
  assert.ok(queue.progress(chat.id) !== null)
})

test('watchdog is disabled when silentCommandTimeoutMs is 0', async t => {
  let probeCalls = 0
  const { queue, driver, chat } = await setupQueue(t, {
    silentCommandTimeoutMs: 0,
    intervalMs: 15,
    probe: async () => {
      probeCalls++
      return makeProbe({ state: 'quiet', lastChangeAt: Date.now() - 10_000 })
    }
  })

  queue.enqueue(chat.id, 'alice', { clientMessageId: 'disabled-1', text: 'hung while disabled', attachments: [], quote: null })
  await until(() => driver.sent.length === 1)
  await sleep(120)
  await queue.checkSilentTurns()

  assert.equal(probeCalls, 0)
  assert.equal(driver.interrupted.length, 0)
  assert.ok(queue.progress(chat.id) !== null)
})

test('watchdog interrupts quiet hung turn, enqueues 1 recovery message, and does not loop on second consecutive hang', async t => {
  const { db, queue, driver, chat } = await setupQueue(t, {
    silentCommandTimeoutMs: 50,
    intervalMs: 15,
    probe: async target => makeProbe({
      state: 'quiet',
      lastChangeAt: (target.startedAt ?? Date.now()) - 1000,
      outputUpdatedAt: null
    })
  })

  const first = queue.enqueue(chat.id, 'alice', {
    clientMessageId: 'hung-1',
    text: 'run hung command',
    attachments: [],
    quote: null
  })

  // Wait for first turn to be interrupted and recovery turn to be dispatched and also interrupted.
  await until(() => driver.interrupted.length === 2)
  await until(() => queue.progress(chat.id) === null)
  // Give a couple more ticks to ensure no 3rd turn is spawned.
  await sleep(80)

  assert.equal(driver.sent.length, 2)
  assert.equal(driver.interrupted.length, 2)

  const watchdogItems = db.prepare(`SELECT q.client_id, q.author, m.text, m.sender_kind, m.sender_label, m.sender_source
    FROM queue_items q JOIN messages m ON m.id=q.message_id
    WHERE q.chat_id=? AND q.client_id LIKE 'watchdog-%'`).all(chat.id) as {
    client_id: string; author: string; text: string; sender_kind: string; sender_label: string; sender_source: string
  }[]

  assert.equal(watchdogItems.length, 1)
  assert.equal(watchdogItems[0].client_id, `watchdog-${first.ticket}`)
  assert.equal(watchdogItems[0].author, 'alice')
  assert.equal(watchdogItems[0].sender_kind, 'script')
  assert.equal(watchdogItems[0].sender_label, 'watchdog')
  assert.equal(watchdogItems[0].sender_source, 'cockpit-lite')
  assert.match(watchdogItems[0].text, /^Команда прервана автоматически после \d+ мин без активности\./)

  // After a successful completed turn, consecutive stop counter resets.
  const third = queue.enqueue(chat.id, 'alice', {
    clientMessageId: 'ok-after-hang',
    text: 'healthy turn',
    attachments: [],
    quote: null
  })
  await until(() => driver.sent.length === 3)
  driver.completeTurn(driver.sent[2].id, 'recovered')
  await until(() => db.prepare('SELECT outcome FROM queue_items WHERE ticket=?').get(third.ticket)?.outcome === 'completed')

  // Now a new hung turn should again enqueue 1 recovery message.
  const fourth = queue.enqueue(chat.id, 'alice', {
    clientMessageId: 'hung-after-ok',
    text: 'hung again',
    attachments: [],
    quote: null
  })
  await until(() => driver.interrupted.length === 4)
  await until(() => queue.progress(chat.id) === null)

  const allWatchdogItems = db.prepare(`SELECT client_id FROM queue_items WHERE chat_id=? AND client_id LIKE 'watchdog-%' ORDER BY rowid`)
    .all(chat.id) as { client_id: string }[]
  assert.deepEqual(allWatchdogItems.map(r => r.client_id), [`watchdog-${first.ticket}`, `watchdog-${fourth.ticket}`])
})
