import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyRequest } from 'fastify'
import websocket from '@fastify/websocket'
import { createReadStream } from 'node:fs'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { openDb, transaction } from '../storage/db.js'
import { Attachments, maxAttachmentBytes } from '../storage/attachments.js'
import { chatById, createChat, history, messageCounts, jumpMessage, quoteFor, readDraft, storeDraft, type Chat } from '../storage/history.js'
import { createDrivers, modelCapabilities } from '../drivers/registry.js'
import type { Driver } from '../drivers/types.js'
import { HttpError } from '../core/errors.js'
import { allowed, efforts, loadConfig, type Config } from '../core/config.js'
import { Hub } from '../core/hub.js'
import { Scheduler } from '../core/scheduler.js'
import { Quotas } from '../core/quotas.js'
import { Queue } from '../core/queue.js'
import { importJsonl } from '../adapters/legacy-jsonl.js'
import { enqueueMail, resolveSession } from '../adapters/chat-send.js'
import { visibleMessageText } from '../storage/senders.js'
import type { ChatSummary, Folder, Goal, Sender } from '../shared/protocol.js'

type Params = { id: string; ticket: string; schedId: string }
type Query = { cursor?: string; after?: string; anchor?: string; limit?: string; sinceSeq?: string; refresh?: string }
const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '../public')
const uploadMimes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream']

function body(request: FastifyRequest) {
  if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
    throw new HttpError(400, 'Expected a JSON object')
  }
  return request.body as Record<string, unknown>
}
function string(value: unknown, limit: number, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > limit || (!allowEmpty && !value.trim())) {
    throw new HttpError(400, 'Invalid text field')
  }
  return value
}
function flag(value: unknown) {
  if (typeof value !== 'boolean') throw new HttpError(400, 'Invalid boolean field')
  return value
}
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new HttpError(400, 'Invalid number field')
  }
  return value
}
function attachments(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 8) throw new HttpError(400, 'Expected up to eight attachments')
  return [...new Set(value.map(id => string(id, 80)))]
}
function param(request: FastifyRequest) { return request.params as Params }
function query(request: FastifyRequest) { return request.query as Query }

function suppliedSender(request: FastifyRequest, data: Record<string, unknown>): Sender | undefined {
  const script = request.headers['x-cockpit-script']
  const chat = request.headers['x-cockpit-sender']
  const kind = data.senderKind ?? (script ? 'script' : chat ? 'chat' : undefined)
  if (kind !== 'script' && kind !== 'chat') return
  const label = data.senderLabel ?? (kind === 'chat' ? chat : script && !String(script).startsWith('/') ? script : undefined)
  const source = data.senderSource ?? (kind === 'script' && typeof script === 'string' && script.startsWith('/') ? script : undefined)
  const senderSource = typeof source === 'string' && source.trim() ? source.trim() : undefined
  const senderLabel = typeof label === 'string' && label.trim() ? label.trim()
    : kind === 'chat' ? 'Другой чат' : senderSource ? `Скрипт · ${basename(senderSource)}` : 'Скрипт'
  return { senderKind: kind, senderLabel, senderSource }
}
const pathInside = (root: string, path: string) => {
  const delta = relative(root, path)
  return delta !== '..' && !delta.startsWith('..' + sep) && !isAbsolute(delta)
}
const plainFileTypes = new Set(['.log', '.md', '.txt', '.json', '.ts', '.js', '.py', '.sh', '.toml', '.yml', '.yaml'])
const previewFileTypes: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.tif': 'image/tiff', '.tiff': 'image/tiff'
}
const fileRealpath = async (path: string) => {
  try { return await realpath(path) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes(code ?? '')) return undefined
    throw error
  }
}

export async function createServer(config: Config, driver?: Driver) {
  const db = openDb(config.dataDir)
  const files = new Attachments(db, config.dataDir)
  const hub = new Hub(db)
  const drivers = createDrivers(config, db, driver)
  const capabilities = new Map<string, Awaited<ReturnType<Driver['probe']>>>()
  await Promise.all(Object.values(config.profiles).filter(profile => profile.driver === 'codex').map(async profile => {
    try { capabilities.set(profile.id, await drivers.codex.probe(profile)) }
    catch { /* doctor reports CLI contract diagnostics */ }
  }))
  const queue = new Queue(db, hub, files, drivers, config)
  const scheduler = new Scheduler(db, queue, hub, files)
  const quotas = new Quotas(config, drivers.codex)
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 })
  app.decorateRequest('cockpitUser', '')
  await app.register(websocket, { options: { maxPayload: 16 * 1024, perMessageDeflate: false } })
  const identity = (request: FastifyRequest) => (request as FastifyRequest & { cockpitUser: string }).cockpitUser
  app.addHook('onRequest', async request => {
    const isSocket = request.headers.upgrade?.toLowerCase() === 'websocket'
    const origin = request.headers.origin
    const host = request.headers.host ?? ''
    if (config.mode === 'local' && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)) {
      throw new HttpError(403, 'Invalid local host')
    }
    if (origin && (isSocket || !['GET', 'HEAD', 'OPTIONS'].includes(request.method))) {
      const expected = config.origin ?? `${request.protocol}://${host}`
      if (origin !== expected) throw new HttpError(403, 'Origin mismatch')
    }
    const mutable = request as FastifyRequest & { cockpitUser: string }
    if (config.mode === 'local') mutable.cockpitUser = config.localUser
    else {
      const ip = request.raw.socket.remoteAddress?.replace(/^::ffff:/, '') ?? ''
      if (!config.trustedProxies.includes(ip)) throw new HttpError(403, 'Trusted proxy required')
      const user = request.headers['x-cockpit-user']
      if (user === undefined && request.routeOptions.url === '/api/health') return
      if (typeof user !== 'string' || !/^[\p{L}\p{N}_.@-]{1,128}$/u.test(user)) throw new HttpError(401, 'Trusted identity required')
      mutable.cockpitUser = user
    }
  })
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500
    void reply.code(status).send({ error: status === 500 ? 'Internal server error' : error.message,
      ...(error instanceof HttpError ? error.details : {}) })
  })
  app.addContentTypeParser(uploadMimes, { parseAs: 'buffer', bodyLimit: maxAttachmentBytes }, (_req, data, done) => done(null, data))
  const canRead = (user: string, chat: Chat | undefined): chat is Chat => Boolean(chat && chat.deleted_at === null && allowed(config, user, chat))
  const requireChat = (request: FastifyRequest, legacy = false) => {
    const user = identity(request)
    const { id } = param(request)
    const chat = legacy ? resolveSession(db, id) : chatById(db, id)
    if (!canRead(user, chat)) throw new HttpError(404, 'Chat not found')
    return { user, chat }
  }
  const ownChat = (request: FastifyRequest) => {
    const { chat, user } = requireChat(request)
    if (chat.owner !== user) throw new HttpError(403, 'Chat owner required')
    return { chat, user }
  }
  const getGoal = (id: string) => queue.goalSnapshot(id)
  const chatCapabilities = (chat: Chat) => {
    const profile = config.profiles[chat.profile_id]
    return profile && modelCapabilities(profile, chat.selected_model ?? profile.model, capabilities.get(profile.id))
  }
  function summary(chat: Chat, user: string): ChatSummary {
    const profile = config.profiles[chat.profile_id]
    const latest = db.prepare(`SELECT text,role,created_at FROM messages WHERE chat_id=?
      ORDER BY created_at DESC,row_id DESC LIMIT 1`).get(chat.id)
    const prefs = db.prepare('SELECT last_read_seq,pinned FROM user_chats WHERE user_id=? AND chat_id=?').get(user, chat.id)
    const counts = messageCounts(db, chat.id, Number(prefs?.last_read_seq ?? 0))
    const usage = db.prepare(`SELECT used,context_limit AS "limit",updated_at AS updatedAt FROM chat_usage WHERE chat_id=?`)
      .get(chat.id) as ChatSummary['usage'] | undefined
    const machine = db.prepare('SELECT model FROM session_segments WHERE chat_id=? AND writable=1 ORDER BY id DESC LIMIT 1').get(chat.id)
    const progress = queue.progress(chat.id)
    const processState = queue.state(chat.id)
    return { id: chat.id, title: chat.title, profileId: chat.profile_id, profileLabel: profile?.label ?? chat.profile_id,
      model: chat.selected_model ?? profile?.model ?? null, actualModel: typeof machine?.model === 'string' ? machine.model : null, effort: chat.effort ?? profile?.effort ?? null, updatedAt: chat.updated_at,
      preview: visibleMessageText(String(latest?.text ?? '')).slice(0, 240), progress, usage: usage ?? null,
      activeGoal: getGoal(chat.id)?.status === 'active', pinned: Boolean(chat.pinned_at || prefs?.pinned),
      folder: chat.owner === user ? chat.folder : null, sortOrder: chat.sort_order, owner: chat.owner === user, archived: Boolean(chat.archived),
      routerLocked: Boolean(chat.router_locked), pinned_at: chat.pinned_at, unread: counts.unread_count > 0, ...counts,
      sleeping: processState === 'asleep', processState, driver: profile?.driver ?? 'agy', approvals: queue.approvals(chat.id),
      canPauseGoal: chatCapabilities(chat)?.goalPause ?? !chatCapabilities(chat)?.nativeGoal,
      images: chatCapabilities(chat)?.images ?? false }
  }
  app.get('/api/health', async request => {
    const user = identity(request)
    return { status: 'ok', stage: 2, ...(user ? { user, displayName: config.displayNames[user] } : {}) }
  })
  const profilesFor = (user: string) => Object.values(config.profiles)
    .filter(profile => !profile.users || profile.users.includes(user))
  app.get('/api/profiles', async request => {
    const user = identity(request)
    const profiles = profilesFor(user)
    quotas.refresh(profiles)
    return profiles.map(profile => {
      const { id, label, driver, model, effort } = profile
      const base = capabilities.get(id)
      const imported = config.sources.filter(source => source.owner === user && source.profileId === id).map(source => source.model)
        .filter((model): model is string => Boolean(model))
      const catalog = [...new Set([...(profile.models.length ? profile.models.map(entry => entry.id) : [model ?? null]), ...imported])]
      return { id, label, driver, model: model ?? null, effort: effort ?? null,
        account: quotas.account(id, queue.account(id), (request.query as { quotas?: string }).quotas === '1'),
        models: catalog.map(id => ({ id, capabilities: modelCapabilities(profile, id, base) })) }
    })
  })
  app.get('/api/chats', async request => {
    const user = identity(request)
    return (db.prepare('SELECT * FROM chats WHERE deleted_at IS NULL ORDER BY sort_order ASC,updated_at DESC,id').all() as Chat[])
      .filter(chat => canRead(user, chat)).map(chat => summary(chat, user))
  })
  app.post('/api/chats', async (request, reply) => {
    const user = identity(request)
    const data = body(request)
    const title = string(data.title, 160).trim()
    const profileId = string(data.profileId ?? 'default', 100)
    if (!profilesFor(user).some(profile => profile.id === profileId)) throw new HttpError(404, 'Profile not found')
    const chat = transaction(db, () => {
      const chat = createChat(db, { owner: user, title, profileId })
      hub.append(chat.id, 'chat', {})
      return chat
    })
    hub.notify()
    return reply.code(201).send(summary(chat, user))
  })
  app.get('/api/folders', async request => db.prepare(`SELECT id,name,sort_order AS sortOrder FROM folders
    WHERE owner=? ORDER BY sort_order ASC,updated_at DESC,id`)
    .all(identity(request)) as Folder[])
  app.post('/api/folders', async (request, reply) => {
    const user = identity(request)
    const name = string(body(request).name, 100).trim()
    const folder = { id: randomUUID(), name }
    const result = db.prepare(`INSERT INTO folders(id,owner,name,sort_order,updated_at)
      SELECT ?,?,?,coalesce(max(sort_order)+1,0),? FROM folders WHERE owner=?
      ON CONFLICT(owner,name) DO NOTHING RETURNING sort_order AS sortOrder`)
      .get(folder.id, user, name, Date.now(), user)
    if (!result) throw new HttpError(409, 'Folder already exists')
    return reply.code(201).send({ ...folder, ...result })
  })
  type ChatPosition = Pick<Chat, 'id' | 'folder' | 'sort_order'>
  const folderChats = db.prepare(`SELECT id,folder,sort_order FROM chats WHERE owner=? AND folder IS ?
    AND deleted_at IS NULL ORDER BY sort_order ASC,updated_at DESC,id`)
  const chatsInFolder = (owner: string, folder: string | null) => folderChats.all(owner, folder) as ChatPosition[]
  const setPosition = db.prepare('UPDATE chats SET folder=?,sort_order=? WHERE id=?')
  const nextPosition = db.prepare(`SELECT coalesce(max(sort_order)+1,0) AS position FROM chats
    WHERE owner=? AND folder IS ? AND deleted_at IS NULL`)
  const ownsFolder = db.prepare('SELECT 1 FROM folders WHERE id=? AND owner=?')
  app.post('/api/chats/reorder', async request => {
    const user = identity(request)
    const data = body(request)
    const folder = data.folderId === null ? null : string(data.folderId, 100)
    if (!Array.isArray(data.orderedIds)) throw new HttpError(400, 'Expected ordered chat IDs')
    const ids = data.orderedIds.map(id => string(id, 200))
    const ordered = new Set(ids)
    if (ordered.size !== ids.length) throw new HttpError(400, 'Duplicate chat ID')
    transaction(db, () => {
      if (folder !== null && !ownsFolder.get(folder, user)) throw new HttpError(404, 'Folder not found')
      const requested = ids.map(id => {
        const chat = chatById(db, id)
        if (!canRead(user, chat)) throw new HttpError(404, 'Chat not found')
        if (chat.owner !== user) throw new HttpError(403, 'Chat owner required')
        return chat
      })
      const origins = new Set(requested.filter(chat => chat.folder !== folder).map(chat => chat.folder))
      const destination = [...requested, ...chatsInFolder(user, folder).filter(chat => !ordered.has(chat.id))]
      const save = (group: string | null, chats: ChatPosition[]) => {
        chats.forEach((chat, position) => {
          if (chat.folder === group && chat.sort_order === position) return
          setPosition.run(group, position, chat.id)
          hub.append(chat.id, 'chat', {}, user)
        })
      }
      save(folder, destination)
      for (const origin of origins) save(origin, chatsInFolder(user, origin))
    })
    hub.notify()
    return { reordered: true }
  })
  const deleteFolder = (user: string, id: string) => {
    transaction(db, () => {
      const chats = chatsInFolder(user, id)
      const start = Number(nextPosition.get(user, null)!.position)
      if (!db.prepare('DELETE FROM folders WHERE id=? AND owner=?').run(id, user).changes) {
        throw new HttpError(404, 'Folder not found')
      }
      chats.forEach((chat, index) => {
        setPosition.run(null, start + index, chat.id)
        hub.append(chat.id, 'chat', {}, user)
      })
    })
    hub.notify()
    return { deleted: true }
  }
  app.delete('/api/folders/:id', async request => deleteFolder(identity(request), param(request).id))
  app.delete('/api/folders', async request => deleteFolder(identity(request), string(body(request).id, 100)))
  app.patch('/api/chats/:id', async request => {
    const { chat, user } = ownChat(request)
    const data = body(request)
    const title = data.title === undefined ? chat.title : string(data.title, 160).trim()
    const folder = data.folder === undefined ? chat.folder : data.folder === null ? null : string(data.folder, 100)
    if (folder && !ownsFolder.get(folder, user)) {
      throw new HttpError(404, 'Folder not found')
    }
    const pinnedAt = data.pinned === undefined ? chat.pinned_at : flag(data.pinned) ? chat.pinned_at ?? Date.now() : null
    const archived = data.archived === undefined ? chat.archived : Number(flag(data.archived))
    const routerLocked = data.routerLocked === undefined ? chat.router_locked : Number(flag(data.routerLocked))
    transaction(db, () => {
      const position = folder === chat.folder ? chat.sort_order : Number(nextPosition.get(user, folder)!.position)
      db.prepare('UPDATE chats SET title=?,folder=?,sort_order=?,pinned_at=?,archived=?,router_locked=? WHERE id=?')
        .run(title, folder, position, pinnedAt, archived, routerLocked, chat.id)
      if (data.pinned !== undefined) db.prepare('UPDATE user_chats SET pinned=0 WHERE chat_id=? AND user_id=?').run(chat.id, user)
      hub.append(chat.id, 'chat', {})
    })
    hub.notify()
    return summary(chatById(db, chat.id)!, user)
  })
  app.delete('/api/chats/:id', async request => {
    const { chat } = ownChat(request)
    queue.deleteChat(chat.id)
    return { deleted: true }
  })
  function routeSettings(user: string, data: Record<string, unknown>, chat?: Chat) {
    const profileId = string(data.profileId, 100)
    const profile = profilesFor(user).find(profile => profile.id === profileId)
    if (!profile) throw new HttpError(404, 'Profile not found')
    const model = data.model === undefined && chat?.profile_id === profileId ? chat.selected_model
      : data.model === null || (data.model === undefined && chat) ? null : string(data.model, 160)
    if (model && model !== profile.model && model !== (chat?.profile_id === profileId ? chat.selected_model : null) &&
      !profile.models.some(entry => entry.id === model) &&
      !config.sources.some(source => source.owner === user && source.profileId === profileId && source.model === model)) {
      throw new HttpError(400, 'Unknown model')
    }
    const available = modelCapabilities(profile, model ?? profile.model, capabilities.get(profileId)).efforts
    const effort = data.effort ?? null
    if (effort !== null && (typeof effort !== 'string' || !efforts.some(level => level === effort) || !available.includes(effort))) {
      throw new HttpError(400, 'Invalid effort')
    }
    return { profileId, model, effort }
  }
  app.put('/api/chats/:id/profile', async request => {
    const { chat, user } = ownChat(request)
    const data = body(request)
    const { profileId, model, effort } = routeSettings(user, data, chat)
    await queue.changeProfile(chat.id, profileId, effort, model, data.carryContext === true)
    return summary(chatById(db, chat.id)!, user)
  })
  app.post('/api/models/bulk', async request => {
    const user = identity(request)
    const data = body(request)
    const { profileId, model, effort } = routeSettings(user, data)
    const ids = data.chatIds === undefined ? db.prepare(`SELECT c.id FROM chats c
      WHERE c.owner=? AND c.deleted_at IS NULL AND c.archived=0 AND c.pinned_at IS NULL AND NOT EXISTS
      (SELECT 1 FROM user_chats p WHERE p.chat_id=c.id AND p.user_id=c.owner AND p.pinned=1)
      ORDER BY c.id`).all(user).map(row => String(row.id)) : (() => {
        if (!Array.isArray(data.chatIds)) throw new HttpError(400, 'Expected chatIds array')
        return [...new Set(data.chatIds.map(id => string(id, 200)))]
      })()
    for (const id of ids) {
      const chat = chatById(db, id)
      if (!chat || chat.owner !== user || chat.deleted_at !== null) throw new HttpError(404, 'Chat not found')
    }
    return queue.changeProfiles(ids, profileId, effort, model, false, true)
  })
  app.post('/api/chats/:id/restart', async request => {
    const { chat } = ownChat(request)
    await queue.restart(chat.id)
    return { restarted: true }
  })
  app.put('/api/chats/:id/preferences', async request => {
    const { chat, user } = requireChat(request)
    const data = body(request)
    transaction(db, () => {
      const old = db.prepare('SELECT pinned,seen_at,last_read_seq FROM user_chats WHERE user_id=? AND chat_id=?').get(user, chat.id)
      const latest = data.seen === true && db.prepare('SELECT max(row_id) AS seq FROM messages WHERE chat_id=?').get(chat.id)
      const seen = latest ? Date.now() : Number(old?.seen_at ?? 0)
      const seq = latest ? Number(latest.seq ?? 0) : Number(old?.last_read_seq ?? 0)
      const pinned = typeof data.pinned === 'boolean' ? Number(data.pinned) : Number(old?.pinned ?? 0)
      db.prepare(`INSERT INTO user_chats(user_id,chat_id,seen_at,pinned,last_read_seq) VALUES (?,?,?,?,?)
        ON CONFLICT(user_id,chat_id) DO UPDATE SET pinned=excluded.pinned,seen_at=excluded.seen_at,
        last_read_seq=excluded.last_read_seq`).run(user, chat.id, seen, pinned, seq)
      hub.append(chat.id, 'chat', {}, user)
    })
    hub.notify()
    return summary(chat, user)
  })
  app.get('/api/chats/:id/questions', async request => {
    const { chat } = requireChat(request)
    const { direction, from } = request.query as { direction?: string; from?: string }
    if (direction !== 'up' && direction !== 'down') throw new HttpError(400, 'Invalid direction')
    return jumpMessage(db, chat.id, 'questions', direction, from === undefined ? undefined : string(from, 200))
  })
  app.get('/api/chats/:id/jump', async request => {
    const { chat } = requireChat(request)
    const { mode, direction, from, before } = request.query as Record<string, unknown>
    if (mode !== 'mine' && mode !== 'questions') throw new HttpError(400, 'Invalid jump mode')
    if (direction !== 'up' && direction !== 'down') throw new HttpError(400, 'Invalid direction')
    return jumpMessage(db, chat.id, mode, direction, from === undefined ? undefined : string(from, 200),
      before === undefined ? undefined : integer(Number(string(before, 20))))
  })
  app.get('/api/chats/:id/queue', async request => {
    const { chat, user } = requireChat(request)
    return queue.snapshot(chat.id, user)
  })
  app.post('/api/chats/:id/queue/pause', async request => {
    const { chat, user } = requireChat(request)
    queue.pause(chat.id, flag(body(request).paused))
    return queue.snapshot(chat.id, user)
  })
  app.patch('/api/chats/:id/queue/:ticket', async request => {
    const { chat, user } = requireChat(request)
    return queue.updateWaiting(chat.id, user, param(request).ticket, string(body(request).text, 100_000, true))
  })
  app.delete('/api/chats/:id/queue/:ticket', async request => {
    const { chat, user } = requireChat(request)
    return queue.updateWaiting(chat.id, user, param(request).ticket)
  })
  app.get('/api/chats/:id/scheduled', async request => {
    const { chat, user } = requireChat(request)
    return scheduler.list(chat.id, user)
  })
  app.post('/api/chats/:id/scheduled', async (request, reply) => {
    const { chat, user } = requireChat(request)
    const data = body(request)
    const item = scheduler.add(chat.id, user, {
      text: string(data.text ?? '', 100_000, true), attachments: attachments(data.attachments),
      runAt: typeof data.runAt === 'string' ? Date.parse(data.runAt) : integer(data.runAt),
      quoteId: data.quoteId === undefined ? undefined : string(data.quoteId, 200),
      draftRevision: data.draftRevision === undefined ? undefined : integer(data.draftRevision)
    })
    return reply.code(201).send(item)
  })
  app.delete('/api/chats/:id/scheduled/:schedId', async request => {
    const { chat, user } = requireChat(request)
    return scheduler.cancel(chat.id, user, param(request).schedId)
  })
  app.get('/api/chats/:id/messages', async request => {
    const { chat } = requireChat(request)
    const { cursor, after, anchor, limit } = query(request)
    return history(db, chat.id, Math.max(1, integer(limit === undefined ? 50 : Number(limit), 100)),
      cursor && string(cursor, 200), anchor && string(anchor, 200), after && string(after, 200))
  })
  app.post('/api/chats/:id/messages', async (request, reply) => {
    const { chat, user } = requireChat(request)
    const data = body(request)
    const quoteId = data.quote && typeof data.quote === 'object' ? (data.quote as { messageId?: unknown }).messageId : data.quoteId
    const receipt = queue.enqueue(chat.id, user, { text: string(data.text ?? '', 100_000, true),
      clientMessageId: string(data.clientMessageId, 200), attachments: attachments(data.attachments),
      attribution: suppliedSender(request, data) ?? { senderKind: 'human', senderLabel: config.displayNames[user] ?? user },
      quote: quoteId ? quoteFor(db, chat.id, string(quoteId, 200)) : null,
      urgent: data.urgent === undefined ? false : flag(data.urgent),
      draftRevision: data.draftRevision === undefined ? undefined : integer(data.draftRevision) })
    return reply.code(202).send(receipt)
  })
  app.post('/api/chats/:id/stop', async request => {
    const { chat } = requireChat(request)
    const ticket = string(body(request).ticket, 100)
    if (!await queue.stop(chat.id, ticket)) throw new HttpError(409, 'Turn is no longer active')
    return { stopped: true, ticket }
  })
  app.post('/api/chats/:id/retry/:ticket', async (request, reply) => {
    const { chat, user } = requireChat(request)
    const receipt = queue.retry(chat.id, user, param(request).ticket, request.body ? body(request).confirm === true : false)
    return reply.code(202).send(receipt)
  })
  app.get('/api/chats/:id/draft', async request => {
    const { chat, user } = requireChat(request)
    return readDraft(db, user, chat.id)
  })
  app.put('/api/chats/:id/draft', async request => {
    const { chat, user } = requireChat(request)
    const data = body(request)
    const result = transaction(db, () => {
      const current = readDraft(db, user, chat.id)
      if (current.revision !== integer(data.revision)) throw new HttpError(409, 'Draft revision conflict', { draft: current })
      const ids = attachments(data.attachments)
      if (!ids.every(id => files.owns(user, id))) throw new HttpError(404, 'Attachment not found')
      const draft = storeDraft(db, user, chat.id, { text: string(data.text ?? '', 100_000, true),
        quote: data.quoteId ? quoteFor(db, chat.id, string(data.quoteId, 200)) : null,
        attachments: ids, revision: current.revision })
      hub.append(chat.id, 'draft', draft, user)
      return draft
    })
    hub.notify()
    return result
  })
  app.get('/api/files', async (request, reply) => {
    const { path, download } = request.query as { path?: string; download?: string }
    if (!identity(request)) throw new HttpError(401, 'Trusted identity required')
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new HttpError(403, 'Absolute file path required')
    const canonical = await fileRealpath(path)
    if (!canonical) throw new HttpError(404, 'File not found')
    const roots = await Promise.all(config.allowedFileRoots.map(fileRealpath))
    const permitted = (file: string) => roots.some(root => root && pathInside(root, file))
    if (!permitted(canonical)) throw new HttpError(403, 'File outside allowed roots')
    const handle = await open(canonical, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(error => {
      if (['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ELOOP', 'ENXIO'].includes(error.code)) throw new HttpError(404, 'File not found')
      throw error
    })
    try {
      // Check the actual opened file in case a parent directory changed after realpath.
      const opened = await fileRealpath(`/proc/self/fd/${handle.fd}`)
      if (!opened || !permitted(opened)) throw new HttpError(403, 'File outside allowed roots')
      const info = await handle.stat()
      if (!info.isFile()) throw new HttpError(404, 'File not found')
      const extension = extname(opened).toLowerCase()
      const type = plainFileTypes.has(extension) ? 'text/plain; charset=utf-8' : previewFileTypes[extension] ?? 'application/octet-stream'
      if (download === '1') {
        const name = basename(path)
        const ascii = name.replace(/[^ -~]|["\\]/g, '_')
        const encoded = encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)
        void reply.header('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`)
      }
      if (type === 'image/svg+xml') void reply.header('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'")
      return reply.type(type).header('Content-Length', info.size).header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff').send(handle.createReadStream())
    } catch (error) {
      await handle.close()
      throw error
    }
  })
  app.post('/api/attachments', { bodyLimit: maxAttachmentBytes }, async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) throw new HttpError(415, 'Send raw attachment bytes')
    const { name } = request.query as { name?: string }
    return reply.code(201).send(await files.put(identity(request), request.body, name === undefined ? undefined : string(name, 512)))
  })
  app.get('/api/attachments/:id/info', async request => {
    const user = identity(request)
    return files.info(user, param(request).id, chat => allowed(config, user, chat))
  })
  app.get('/api/attachments/:id', async (request, reply) => {
    const user = identity(request)
    const file = await files.get(user, param(request).id, chat => allowed(config, user, chat))
    if (file.name) {
      const name = encodeURIComponent(file.name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)
      void reply.header('Content-Disposition', `attachment; filename*=UTF-8''${name}`)
    }
    return reply.type(file.mime).header('Content-Length', file.size).header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff').send(file.stream)
  })
  app.get('/api/chats/:id/goal', async request => {
    const { chat } = requireChat(request)
    return query(request).refresh === '1' ? queue.goal(chat.id, { type: 'get' }, Boolean(chatCapabilities(chat)?.nativeGoal))
      : getGoal(chat.id)
  })
  app.post('/api/chats/:id/goal', async request => {
    const { chat } = requireChat(request)
    const data = body(request)
    const status = data.status ?? 'active'
    if (status !== 'active' && status !== 'paused' && status !== 'completed') throw new HttpError(400, 'Invalid goal status')
    const goal: Goal = { text: string(data.text ?? getGoal(chat.id)?.text, 3000), status, updatedAt: Date.now() }
    return queue.goal(chat.id, { type: 'set', goal }, Boolean(chatCapabilities(chat)?.nativeGoal))
  })
  app.post('/api/chats/:id/goal/:action', async request => {
    const { chat } = requireChat(request)
    const { action } = request.params as Params & { action: string }
    if (action !== 'pause' && action !== 'resume' && action !== 'clear') throw new HttpError(404, 'Unknown goal action')
    const caps = chatCapabilities(chat)
    if (action !== 'clear' && caps?.nativeGoal && !caps.goalPause) throw new HttpError(409, 'Goal pause is unavailable')
    return queue.goal(chat.id, { type: action }, Boolean(caps?.nativeGoal))
  })
  app.post('/api/chats/:id/approval', async request => {
    const { chat } = requireChat(request)
    const data = body(request)
    if (data.decision !== 'allow' && data.decision !== 'deny') throw new HttpError(400, 'Invalid approval response')
    await queue.replyToApproval(chat.id, string(data.requestId, 100), data.decision)
    return { answered: true }
  })
  app.get('/api/chats/:id/delegates', async request => db.prepare(`SELECT id,title,status,detail,message_id AS messageId,
    started_at AS startedAt,finished_at AS finishedAt FROM delegates WHERE chat_id=? ORDER BY started_at DESC LIMIT 100`)
    .all(requireChat(request).chat.id))
  app.post('/api/sessions/:id/queue', async (request, reply) => {
    const { chat, user } = requireChat(request, true)
    const key = request.headers['idempotency-key']
    const data = body(request)
    return reply.code(202).send(enqueueMail(queue, chat.id, user, data, typeof key === 'string' ? key : undefined,
      value => string(value, 100_000), suppliedSender(request, data)))
  })
  app.get('/ws', { websocket: true }, (socket, request) => {
    const user = identity(request)
    const value = query(request).sinceSeq
    const since = value === undefined ? undefined : Number(value)
    hub.subscribe(socket, user, (id, type) => {
      const chat = chatById(db, id)
      return type === 'chat_deleted' ? Boolean(chat && allowed(config, user, chat)) : canRead(user, chat)
    },
      since !== undefined && Number.isSafeInteger(since) && since >= 0 ? since : undefined)
  })
  const types: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
    '.svg': 'image/svg+xml', '.png': 'image/png' }
  const staticFile = async (file: string) => {
    const path = resolve(publicDir, file)
    const internal = relative(publicDir, path)
    if (internal.startsWith('..') || internal.startsWith('/')) throw new HttpError(404, 'File not found')
    try { if (!(await stat(path)).isFile()) throw new Error('not a file') }
    catch { throw new HttpError(404, 'File not found') }
    return { stream: createReadStream(path), mime: types[extname(path)] ?? 'application/octet-stream' }
  }
  app.get('/', async (_req, reply) => {
    const asset = await staticFile('index.html')
    return reply.type(asset.mime).header('Cache-Control', 'no-cache').send(asset.stream)
  })
  app.get('/assets/*', async (request, reply) => {
    const asset = await staticFile(join('assets', (request.params as { '*': string })['*']))
    return reply.type(asset.mime).header('Cache-Control', 'public, max-age=31536000, immutable').send(asset.stream)
  })
  let closing = false
  let importTask: Promise<void> = Promise.resolve()
  const importSignal = new AbortController()
  if (config.sources.length) importTask = (async () => {
    while (!closing) {
      for (const source of config.sources) {
        if (closing) break
        try {
          const readers = new Set([source.owner])
          for (const [user, grants] of Object.entries(config.acl)) {
            if (grants.includes(source.chatId)) readers.add(user)
          }
          const result = await importJsonl(db, source, hub, files, {
            profile: config.profiles[source.profileId], readers: [...readers]
          })
          if (result.skipped) console.info('Skipped unsupported or malformed legacy rows:', result.skipped)
        } catch (error) {
          console.error('Legacy import failed:', (error as NodeJS.ErrnoException).code ?? 'invalid source')
        }
      }
      await sleep(2000, undefined, { signal: importSignal.signal, ref: false }).catch(() => {})
    }
  })()
  app.addHook('preClose', async () => { hub.close() })
  app.addHook('onClose', async () => {
    closing = true
    importSignal.abort()
    scheduler.close()
    await Promise.all([queue.close(), importTask, quotas.close()])
    db.close()
  })
  queue.recover()
  scheduler.start()
  return { app, db, queue, scheduler }
}

async function main() {
  const config = loadConfig()
  const { app } = await createServer(config)
  await app.listen({ host: config.host, port: config.port })
  console.log(`Cockpit Lite listening at ${app.listeningOrigin}`)
  const close = () => { void app.close().catch(() => { process.exitCode = 1 }) }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Startup failed')
    process.exitCode = 1
  })
}
