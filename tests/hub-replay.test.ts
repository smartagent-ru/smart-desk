import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { WebSocket } from '@fastify/websocket'
import { Hub } from '../src/core/hub.js'
import { readLegacyStatuses } from '../src/adapters/legacy-bridge.js'
import type { UserAccount } from '../src/shared/protocol.js'
import { openDb, transaction } from '../src/storage/db.js'
import { createChat } from '../src/storage/history.js'

const alice: UserAccount = {
  id: 'alice',
  username: 'alice',
  displayName: 'Alice',
  role: 'admin',
  allowedChats: 'all',
  createdAt: 0,
  disabledAt: null
}

class FakeSocket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  sent: Record<string, unknown>[] = []
  closed = false

  send(data: string) {
    this.sent.push(JSON.parse(data))
  }

  close() {
    this.readyState = 3
    this.closed = true
    this.emit('close')
  }

  terminate() {
    this.close()
  }
}

function seedEvents(hub: Hub, db: ReturnType<typeof openDb>, chatId: string, count: number) {
  transaction(db, () => {
    for (let i = 1; i <= count; i++) hub.append(chatId, 'delta', { i })
  })
}

async function flushTicks(ms = 30) {
  await new Promise(resolve => setTimeout(resolve, ms))
}

test('Hub sends snapshot immediately when sinceSeq lags behind latest by more than maxReplayGap', async () => {
  const db = openDb(':memory:')
  const hub = new Hub(db, { maxReplayGap: 50, pruneIntervalMs: 0 })
  try {
    const chat = createChat(db, { title: 'Replay gap', owner: alice.id, profileId: 'default' })
    seedEvents(hub, db, chat.id, 120)

    const socket = new FakeSocket()
    hub.subscribe(socket as unknown as WebSocket, alice.id, () => alice, () => true, 10)
    await flushTicks()

    assert.deepEqual(socket.sent, [{ type: 'snapshot', seq: 120 }])

    // Subsequent live events still stream normally from the snapshot cursor.
    hub.append(chat.id, 'delta', { i: 121 })
    hub.notify()
    await flushTicks()

    const types = socket.sent.map(frame => frame.type)
    assert.deepEqual(types, ['snapshot', 'delta', 'cursor'])
    assert.equal(socket.sent[1].seq, 121)
    assert.equal(socket.sent[2].seq, 121)
  } finally {
    hub.close()
    db.close()
  }
})

test('Hub replays events in batches when sinceSeq lag is within maxReplayGap', async () => {
  const db = openDb(':memory:')
  const hub = new Hub(db, { maxReplayGap: 500, pruneIntervalMs: 0 })
  try {
    const chat = createChat(db, { title: 'Small replay', owner: alice.id, profileId: 'default' })
    seedEvents(hub, db, chat.id, 260)

    const socket = new FakeSocket()
    // Lag is 250 (> 200 single batch, <= 500 maxReplayGap), so it must span 2 batches via setTimeout(..., 0).
    hub.subscribe(socket as unknown as WebSocket, alice.id, () => alice, () => true, 10)
    await flushTicks(80)

    assert.deepEqual(socket.sent[0], { type: 'connected', seq: 10 })
    const deltas = socket.sent.filter(frame => frame.type === 'delta')
    assert.equal(deltas.length, 250)
    assert.equal(deltas[0].seq, 11)
    assert.equal(deltas[deltas.length - 1].seq, 260)
    assert.deepEqual(socket.sent[socket.sent.length - 1], { type: 'cursor', seq: 260 })
  } finally {
    hub.close()
    db.close()
  }
})

test('Hub prunes old events in bounded batches and sends snapshot for pruned sinceSeq', async () => {
  const db = openDb(':memory:')
  const hub = new Hub(db, { maxReplayGap: 1000, maxRetainedEvents: 30, pruneBatchSize: 25, pruneIntervalMs: 0 })
  try {
    const chat = createChat(db, { title: 'Prune test', owner: alice.id, profileId: 'default' })
    seedEvents(hub, db, chat.id, 100)

    // Excess is 70 rows (seq 1..70); batch size is 25 -> 25, 25, 20, then 0.
    assert.equal(hub.pruneOnce(), 25)
    assert.equal(hub.pruneOnce(), 25)
    assert.equal(hub.pruneOnce(), 20)
    assert.equal(hub.pruneOnce(), 0)

    const bounds = db.prepare('SELECT count(*) AS count, min(seq) AS earliest, max(seq) AS latest FROM events').get()
    assert.equal(Number(bounds?.count), 30)
    assert.equal(Number(bounds?.earliest), 71)
    assert.equal(Number(bounds?.latest), 100)

    // Client with pruned sinceSeq=50 (even though lag 50 <= maxReplayGap 1000) gets snapshot.
    const staleSocket = new FakeSocket()
    hub.subscribe(staleSocket as unknown as WebSocket, alice.id, () => alice, () => true, 50)
    await flushTicks()
    assert.deepEqual(staleSocket.sent, [{ type: 'snapshot', seq: 100 }])

    // Client at boundary sinceSeq=70 (next needed seq is 71 == earliest) replays 71..100 cleanly.
    const boundarySocket = new FakeSocket()
    hub.subscribe(boundarySocket as unknown as WebSocket, alice.id, () => alice, () => true, 70)
    await flushTicks()
    assert.deepEqual(boundarySocket.sent[0], { type: 'connected', seq: 70 })
    const replayed = boundarySocket.sent.filter(frame => frame.type === 'delta')
    assert.equal(replayed.length, 30)
    assert.equal(replayed[0].seq, 71)
    assert.equal(replayed[29].seq, 100)
  } finally {
    hub.close()
    db.close()
  }
})

test('readLegacyStatuses logs compact diagnostics for empty or malformed stdout', async () => {
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  try {
    await assert.rejects(
      () => readLegacyStatuses([process.execPath, '-e', 'process.stdout.write("   ")'], AbortSignal.timeout(3000)),
      /Empty legacy status stdout/
    )
    assert.ok(warnings.some(line => line.includes('empty stdout') && line.includes('len=3')))

    warnings.length = 0
    await assert.rejects(
      () => readLegacyStatuses([process.execPath, '-e', 'process.stdout.write("{\\"a\\":")'], AbortSignal.timeout(3000)),
      /Invalid legacy status JSON/
    )
    assert.ok(warnings.some(line => line.includes('JSON parse failed') && line.includes('len=5') && line.includes('preview=')))
  } finally {
    console.warn = origWarn
  }
})
