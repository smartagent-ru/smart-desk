import type { WebSocket } from '@fastify/websocket'
import type { LiveEvent, UserAccount } from '../shared/protocol.js'
import type { Db } from '../storage/db.js'

type EventRow = { seq: number; chat_id: string; type: string; payload: string; audience: string | null; at: number }
type Client = { socket: WebSocket; cursor: number; user: string; account: () => UserAccount | undefined;
  canRead: (account: UserAccount, chat: string, type: string) => boolean; scheduled: boolean }
export type HubOptions = {
  maxReplayGap?: number
  maxRetainedEvents?: number
  pruneBatchSize?: number
  pruneIntervalMs?: number
}

const maxPending = 512 * 1024
const defaultMaxReplayGap = 2000
const defaultMaxRetainedEvents = 50_000
const defaultPruneBatchSize = 5_000
const defaultPruneIntervalMs = 10_000

export class Hub {
  private readonly clients = new Set<Client>()
  private readonly maxReplayGap: number
  private readonly maxRetainedEvents: number
  private readonly pruneBatchSize: number
  private pruneTimer?: ReturnType<typeof setInterval>

  constructor(private readonly db: Db, options: HubOptions = {}) {
    this.maxReplayGap = options.maxReplayGap ?? defaultMaxReplayGap
    this.maxRetainedEvents = options.maxRetainedEvents ?? defaultMaxRetainedEvents
    this.pruneBatchSize = options.pruneBatchSize ?? defaultPruneBatchSize
    const pruneIntervalMs = options.pruneIntervalMs ?? defaultPruneIntervalMs
    if (pruneIntervalMs > 0) {
      this.pruneTimer = setInterval(() => {
        try { this.pruneOnce() }
        catch { /* db may be closing or busy; next tick retries */ }
      }, pruneIntervalMs)
      this.pruneTimer.unref()
    }
  }

  get clientCount() {
    return this.clients.size
  }

  append(chatId: string, type: string, payload: unknown, audience: string | null = null) {
    this.db.prepare('INSERT INTO events(chat_id,type,payload,audience,at) VALUES (?,?,?,?,?)')
      .run(chatId, type, JSON.stringify(payload), audience, Date.now())
  }

  pruneOnce(): number {
    if (this.maxRetainedEvents <= 0 || this.pruneBatchSize <= 0) return 0
    const bounds = this.db.prepare('SELECT min(seq) AS earliest, max(seq) AS latest FROM events').get()
    const earliest = Number(bounds?.earliest ?? 0)
    const latest = Number(bounds?.latest ?? 0)
    const cutoff = latest - this.maxRetainedEvents
    if (earliest <= 0 || latest <= 0 || earliest > cutoff) return 0
    const batch = this.db.prepare('SELECT max(seq) AS ceiling FROM (SELECT seq FROM events WHERE seq<=? ORDER BY seq LIMIT ?)')
      .get(cutoff, this.pruneBatchSize)
    const ceiling = Number(batch?.ceiling ?? 0)
    if (ceiling <= 0) return 0
    const result = this.db.prepare('DELETE FROM events WHERE seq<=?').run(ceiling)
    return Number(result.changes ?? 0)
  }

  notify() {
    for (const client of this.clients) this.schedule(client)
  }

  private schedule(client: Client, yieldLoop = false) {
    if (client.scheduled) return
    client.scheduled = true
    const run = () => {
      client.scheduled = false
      if (!this.clients.has(client) || client.socket.readyState !== 1) return
      const account = client.account()
      if (!account) {
        client.socket.close(1008, 'Account changed')
        return
      }
      const events = this.db.prepare('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT 200')
        .all(client.cursor) as EventRow[]
      for (const row of events) {
        if (client.socket.bufferedAmount > maxPending) {
          client.socket.close(1013, 'Reconnect with last sequence')
          return
        }
        client.cursor = row.seq
        if ((row.audience !== null && row.audience !== client.user) || !client.canRead(account, row.chat_id, row.type)) continue
        const event: LiveEvent = { seq: row.seq, chatId: row.chat_id, type: row.type, payload: JSON.parse(row.payload), at: row.at }
        client.socket.send(JSON.stringify(event))
      }
      client.socket.send(JSON.stringify({ type: 'cursor', seq: client.cursor }))
      if (events.length === 200) this.schedule(client, true)
    }
    if (yieldLoop) setTimeout(run, 0).unref()
    else setImmediate(run)
  }

  subscribe(socket: WebSocket, user: string, account: Client['account'], canRead: Client['canRead'], sinceSeq?: number) {
    const bounds = this.db.prepare('SELECT min(seq) AS earliest, max(seq) AS latest FROM events').get()
    const earliest = Number(bounds?.earliest ?? 0)
    const latest = Number(bounds?.latest ?? 0)
    const reset = sinceSeq === undefined || sinceSeq > latest || latest - sinceSeq > this.maxReplayGap ||
      (earliest > 0 && earliest > sinceSeq + 1)
    const client = { socket, user, account, canRead, cursor: reset ? latest : sinceSeq, scheduled: false }
    this.clients.add(client)
    socket.on('error', () => this.clients.delete(client))
    socket.on('close', () => this.clients.delete(client))
    socket.send(JSON.stringify({ type: reset ? 'snapshot' : 'connected', seq: client.cursor }))
    if (!reset) this.schedule(client)
  }

  disconnectUser(user: string) {
    for (const client of this.clients) {
      if (client.user === user) client.socket.close(1008, 'Account changed')
    }
  }

  close() {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = undefined
    }
    for (const { socket } of this.clients) socket.terminate()
    this.clients.clear()
  }
}
