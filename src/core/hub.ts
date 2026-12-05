import type { WebSocket } from '@fastify/websocket'
import type { LiveEvent, UserAccount } from '../shared/protocol.js'
import type { Db } from '../storage/db.js'

type EventRow = { seq: number; chat_id: string; type: string; payload: string; audience: string | null; at: number }
type Client = { socket: WebSocket; cursor: number; user: string; account: () => UserAccount | undefined;
  canRead: (account: UserAccount, chat: string, type: string) => boolean; scheduled: boolean }
const maxPending = 512 * 1024

export class Hub {
  private readonly clients = new Set<Client>()
  constructor(private readonly db: Db) {}

  append(chatId: string, type: string, payload: unknown, audience: string | null = null) {
    this.db.prepare('INSERT INTO events(chat_id,type,payload,audience,at) VALUES (?,?,?,?,?)')
      .run(chatId, type, JSON.stringify(payload), audience, Date.now())
  }

  notify() {
    for (const client of this.clients) this.schedule(client)
  }

  private schedule(client: Client) {
    if (client.scheduled) return
    client.scheduled = true
    setImmediate(() => {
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
      if (events.length === 200) this.schedule(client)
    })
  }

  subscribe(socket: WebSocket, user: string, account: Client['account'], canRead: Client['canRead'], sinceSeq?: number) {
    const latest = Number(this.db.prepare('SELECT max(seq) AS seq FROM events').get()?.seq ?? 0)
    const reset = sinceSeq === undefined || sinceSeq > latest
    const client = { socket, user, account, canRead, cursor: reset ? latest : sinceSeq, scheduled: false }
    this.clients.add(client)
    socket.on('error', () => this.clients.delete(client))
    socket.on('close', () => this.clients.delete(client))
    socket.send(JSON.stringify({ type: reset ? 'snapshot' : 'connected', seq: client.cursor }))
    this.schedule(client)
  }

  disconnectUser(user: string) {
    for (const client of this.clients) {
      if (client.user === user) client.socket.close(1008, 'Account changed')
    }
  }

  close() {
    for (const { socket } of this.clients) socket.terminate()
    this.clients.clear()
  }
}
