import { randomUUID } from 'node:crypto'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import websocket from '@fastify/websocket'
import { createReadStream } from 'node:fs'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeStage, databaseName, openDb, transaction } from '../storage/db.js'
import { Attachments, maxAttachmentBytes } from '../storage/attachments.js'
import { allBaseChatSortMetrics, allLastTurnIssues, applySingleUserChatSortBoost, applyUserChatSortBoost, batchMessageCounts, canAccessChat, chatById, chatSortMetrics, createChat, firstMessageAfter, history, lastTurnIssue, messageById, messageCounts, jumpMessage, quoteFor, readDraft, seenSequence, setManualUnread, storeDraft, updateUserChatPreferences, type BaseChatSortMetrics, type Chat, type ChatSortMetrics } from '../storage/history.js'
import { createDrivers, modelCapabilities } from '../drivers/registry.js'
import type { Driver } from '../drivers/types.js'
import { HttpError } from '../core/errors.js'
import { efforts, loadConfig, type Config } from '../core/config.js'
import { Hub } from '../core/hub.js'
import { Scheduler } from '../core/scheduler.js'
import { Quotas } from '../core/quotas.js'
import { AgyFailover, agyChatLoad, selectInitialAgyProfile } from '../core/agy-failover.js'
import { Queue } from '../core/queue.js'
import { probeProcessAsync } from '../core/process-probe.js'
import { LegacyPoller } from '../adapters/legacy-poller.js'
import { readLegacyStatuses } from '../adapters/legacy-bridge.js'
import { enqueueMail, resolveSession } from '../adapters/chat-send.js'
import { visibleMessageText } from '../storage/senders.js'
import { Users, sessionSeconds, usernamePattern, userRoleProfile } from '../storage/users.js'
import { TtsStorage } from '../storage/tts.js'
import { Tts } from '../core/tts.js'
import { ttsKinds, type TtsProviderInput } from '../shared/tts.js'
import { absoluteFilePath, fileLinkPath, userRoles, type AllowedChats, type ChatSummary, type Folder, type Goal, type Sender, type UserAccount,
  type Delegate, type DelegateRun, type HistoryPage, type LiveStatus, type UserPatch, type UserRole } from '../shared/protocol.js'

type Auth = { account: UserAccount; viaProxy: boolean }
declare module 'fastify' {
  interface FastifyRequest { cockpitAuth: Auth | null }
}

const sessionCookie = 'cockpit_session'
function cookieToken(request: FastifyRequest) {
  return request.headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(sessionCookie + '='))?.slice(sessionCookie.length + 1)
}
function setSessionCookie(reply: FastifyReply, secure: boolean, token = '') {
  void reply.header('Set-Cookie',
    `${sessionCookie}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? sessionSeconds : 0}${secure ? '; Secure' : ''}`)
}
function username(value: unknown) {
  const name = string(value, 128).trim()
  if (!usernamePattern.test(name)) throw new HttpError(400, 'Invalid username')
  return name
}
function role(value: unknown): UserRole {
  const result = userRoles.find(role => role === value)
  if (!result) throw new HttpError(400, 'Invalid role')
  return result
}
function chatGrants(value: unknown): AllowedChats {
  if (value === 'all') return value
  if (!Array.isArray(value)) throw new HttpError(400, 'Expected chat IDs or all')
  return [...new Set(value.map(id => string(id, 200)))]
}


type Params = { id: string; ticket: string; schedId: string }
type Query = { cursor?: string; after?: string; anchor?: string; afterSeq?: string; limit?: string; sinceSeq?: string; refresh?: string }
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
function ttsSpeed(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new HttpError(400, 'Invalid TTS speed')
  return value
}
function ttsFields(data: Record<string, unknown>) {
  const patch: Partial<TtsProviderInput> = {}
  if ('name' in data) patch.name = string(data.name, 200).trim()
  if ('kind' in data) {
    const kind = ttsKinds.find(kind => kind === data.kind)
    if (!kind) throw new HttpError(400, 'Unknown TTS provider kind')
    patch.kind = kind
  }
  for (const field of ['apiKey', 'baseUrl', 'model', 'voice'] as const) {
    if (field in data) patch[field] = data[field] === null ? null : string(data[field], 4096, true).trim() || null
  }
  if ('speed' in data) patch.speed = ttsSpeed(data.speed)
  if ('default' in data) patch.default = flag(data.default)
  return patch
}
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new HttpError(400, 'Invalid number field')
  }
  return value
}
function attachments(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) throw new HttpError(400, 'Expected up to twenty attachments')
  return [...new Set(value.map(id => string(id, 96)))]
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
const plainFileTypes = new Set(['.log', '.out', '.md', '.txt', '.json', '.ts', '.js', '.py', '.sh', '.toml', '.yml', '.yaml'])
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
  const users = new Users(db)
  const ttsStorage = new TtsStorage(db)
  const tts = new Tts(ttsStorage, config)
  if (config.mode === 'local' && config.bootstrapPassword) {
    users.bootstrap(config.localUser, config.displayNames[config.localUser] ?? config.localUser, config.bootstrapPassword)
  }
  const files = new Attachments(db, config.dataDir)
  const hub = new Hub(db)
  const drivers = createDrivers(config, db, driver)
  const capabilities = new Map<string, Awaited<ReturnType<Driver['probe']>>>()
  await Promise.all(Object.values(config.profiles).filter(profile => profile.driver === 'codex').map(async profile => {
    try { capabilities.set(profile.id, await drivers.codex.probe(profile)) }
    catch { /* doctor reports CLI contract diagnostics */ }
  }))
  const legacy = new LegacyPoller(config, db, hub, files)
  const agyFailover = new AgyFailover(config)
  const queue = new Queue(db, hub, files, drivers, config, legacy, {
    silentCommandTimeoutMs: config.silentCommandTimeoutMs
  }, agyFailover)
  let legacyStatuses = new Map<string, LiveStatus>()
  const statusAbort = new AbortController()
  const bridgeChatIds = new Set(config.sources.filter(source => source.bridgeSendCommand).map(source => source.chatId))
  const legacyStatus = (chat: Chat) => legacyStatuses.get(queue.bridgePrefs(chat).bridgeNativeId ?? '')
  let statusPoll: Promise<void> | undefined
  function pollLegacyStatus() {
    if (statusPoll || !config.legacyStatusCommand) return
    statusPoll = readLegacyStatuses(config.legacyStatusCommand, statusAbort.signal).then(next => {
      if (statusAbort.signal.aborted) return
      const previous = legacyStatuses
      legacyStatuses = next
      const delegateChanges = new Set<string>()
      const changed = [...new Set([...previous.keys(), ...next.keys()])].filter(id => {
        const before = previous.get(id)
        const after = next.get(id)
        if (JSON.stringify(before?.delegateItems) !== JSON.stringify(after?.delegateItems)) delegateChanges.add(id)
        return delegateChanges.has(id) || before?.state !== after?.state || before?.label !== after?.label ||
          before?.action !== after?.action || before?.startedAt !== after?.startedAt || before?.delegates !== after?.delegates ||
          before?.stepCount !== after?.stepCount || before?.activeToolCount !== after?.activeToolCount ||
          before?.queuePaused !== after?.queuePaused || JSON.stringify(before?.queuedItems) !== JSON.stringify(after?.queuedItems)
      })
      if (!changed.length) return
      const changedIds = new Set(changed)
      transaction(db, () => {
        for (const id of bridgeChatIds) {
          const chat = chatById(db, id)
          const nativeId = chat && queue.bridgePrefs(chat).bridgeNativeId
          if (nativeId && changedIds.has(nativeId)) hub.append(id, delegateChanges.has(nativeId) ? 'delegate' : 'chat', {})
        }
      })
      hub.notify()
    }).catch(error => {
      if (!statusAbort.signal.aborted) console.error('Legacy status polling failed:', error instanceof Error ? error.name : 'unknown')
    }).finally(() => { statusPoll = undefined })
  }
  const scheduler = new Scheduler(db, queue, hub, files)
  const quotas = new Quotas(config, drivers.codex)
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 })
  app.decorateRequest('cockpitAuth', null)
  await app.register(websocket, { options: { maxPayload: 16 * 1024, perMessageDeflate: false } })
  const auth = (request: FastifyRequest) => {
    if (!request.cockpitAuth) throw new HttpError(401, 'Authentication required')
    return request.cockpitAuth
  }
  const identity = (request: FastifyRequest) => auth(request).account.id
  const writable = (request: FastifyRequest) => {
    if (auth(request).account.role === 'viewer') throw new HttpError(403, 'Read-only account')
  }
  const admin = (request: FastifyRequest) => {
    if (auth(request).account.role !== 'admin') throw new HttpError(403, 'Administrator required')
  }
  const trustedProxy = (request: FastifyRequest) => config.mode === 'proxy' &&
    config.trustedProxies.includes(request.raw.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '')
  const secure = (request: FastifyRequest) => request.protocol === 'https' ||
    (trustedProxy(request) && (request.headers['x-forwarded-proto'] === 'https' || config.origin?.startsWith('https://') === true))
  const proxyUsername = (request: FastifyRequest) => {
    const header = request.headers['x-cockpit-user']
    return trustedProxy(request) && typeof header === 'string' && usernamePattern.test(header) ? header : undefined
  }
  const resolveAuth = (request: FastifyRequest): Auth | null => {
    const account = users.session(cookieToken(request))
    if (account) return { account, viaProxy: false }
    const username = proxyUsername(request)
    if (username) {
      const account = users.proxy(username)
      if (account && account.disabledAt === null) return { account, viaProxy: true }
    }
    return null
  }
  app.addHook('onRequest', async (request, reply) => {
    const isSocket = request.headers.upgrade?.toLowerCase() === 'websocket'
    const origin = request.headers.origin
    const host = request.headers.host ?? ''
    if (config.mode === 'local' && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)) {
      throw new HttpError(403, 'Invalid local host')
    }
    if (origin && (isSocket || !['GET', 'HEAD', 'OPTIONS'].includes(request.method))) {
      const expected = config.origin ?? `${secure(request) ? 'https' : 'http'}://${host}`
      if (origin !== expected) throw new HttpError(403, 'Origin mismatch')
    }
    const url = request.routeOptions.url
    if (!url?.startsWith('/api/') && url !== '/ws') return
    void reply.header('Cache-Control', 'private, no-store')
    if (url === '/api/auth/login' || url === '/api/auth/logout') return
    request.cockpitAuth = resolveAuth(request)
    if (url === '/api/health') return
    auth(request)
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && url !== '/api/chats/:id/preferences' && url !== '/api/tts/speak') writable(request)
  })
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    const status = error instanceof HttpError ? error.statusCode
      : error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500
    void reply.code(status).send({ error: status === 500 ? 'Internal server error' : error.message,
      ...(error instanceof HttpError ? error.details : {}) })
  })
  app.addContentTypeParser(uploadMimes, { parseAs: 'buffer', bodyLimit: maxAttachmentBytes }, (_req, data, done) => done(null, data))
  const canRead = (account: UserAccount, chat: Chat | undefined): chat is Chat =>
    Boolean(chat && chat.deleted_at === null && canAccessChat(account, chat))
  const requireChat = (request: FastifyRequest, legacy = false) => {
    const { account } = auth(request)
    const user = account.id
    const { id } = param(request)
    const chat = legacy ? resolveSession(db, id) : chatById(db, id)
    if (!canRead(account, chat)) throw new HttpError(404, 'Chat not found')
    return { user, chat }
  }
  const ownChat = (request: FastifyRequest) => {
    const { chat, user } = requireChat(request)
    if (chat.owner !== user) admin(request)
    return { chat, user }
  }
  const attribution = (request: FastifyRequest, data: Record<string, unknown>): Sender => {
    const { account, viaProxy } = auth(request)
    return (viaProxy ? suppliedSender(request, data) : undefined) ??
      { senderKind: 'human', senderLabel: account.displayName }
  }
  const getGoal = (id: string) => queue.goalSnapshot(id)
  const chatCapabilities = (chat: Chat) => {
    const profile = config.profiles[chat.profile_id]
    return profile && modelCapabilities(profile, chat.selected_model ?? profile.model, capabilities.get(profile.id))
  }
  function storedDelegates(chatId: string, runningOnly = false) {
    return db.prepare(`SELECT d.id,d.title,d.status,d.detail,d.message_id AS messageId,
      d.started_at AS startedAt,d.finished_at AS finishedAt,substr(m.text,1,440) AS task
      FROM delegates d LEFT JOIN messages m ON m.id=d.message_id AND m.chat_id=d.chat_id
      AND m.bridge_staging<>${bridgeStage.hidden} WHERE d.chat_id=? ${runningOnly ? "AND d.status='running'" : ''}
      ORDER BY d.started_at DESC`).all(chatId) as (Delegate & { task: string | null })[]
  }
  const SORT_METRICS_TTL_MS = 12_000
  const maxMessageRowIdStmt = db.prepare('SELECT COALESCE(MAX(row_id), 0) AS m FROM messages')
  let sortMetricsCache: { at: number; maxMessageRowId: number; metrics: Map<string, BaseChatSortMetrics> } | null = null
  const getBaseSortMetrics = (chatIds: readonly string[], now: number): Map<string, BaseChatSortMetrics> => {
    const maxMessageRowId = Number(maxMessageRowIdStmt.get()?.m ?? 0)
    if (
      sortMetricsCache &&
      now - sortMetricsCache.at < SORT_METRICS_TTL_MS &&
      sortMetricsCache.maxMessageRowId === maxMessageRowId &&
      chatIds.every(id => sortMetricsCache!.metrics.has(id))
    ) {
      return sortMetricsCache.metrics
    }
    const metrics = allBaseChatSortMetrics(db, chatIds, now)
    sortMetricsCache = { at: now, maxMessageRowId, metrics }
    return metrics
  }
  const getSortMetrics = (chatIds: readonly string[], userId: string): Map<string, ChatSortMetrics> => {
    const now = Date.now()
    const base = getBaseSortMetrics(chatIds, now)
    return applyUserChatSortBoost(db, base, userId, now)
  }
  const getSortMetric = (chatId: string, userId: string): ChatSortMetrics => {
    const now = Date.now()
    const maxMessageRowId = Number(maxMessageRowIdStmt.get()?.m ?? 0)
    if (
      sortMetricsCache &&
      now - sortMetricsCache.at < SORT_METRICS_TTL_MS &&
      sortMetricsCache.maxMessageRowId === maxMessageRowId
    ) {
      const cached = sortMetricsCache.metrics.get(chatId)
      if (cached) return applySingleUserChatSortBoost(db, chatId, cached, userId, now)
    }
    return chatSortMetrics(db, chatId, now, userId)
  }
  type ChatSummaryBatch = {
    latestByChat: Map<string, { text: string; role: string; created_at: number }>
    prefsByChat: Map<string, { last_read_seq: number; pinned: number; manual_unread: number }>
    countsByChat: Map<string, { unread_count: number; question_count: number }>
    usageByChat: Map<string, ChatSummary['usage']>
    machineModelByChat: Map<string, string | null>
    activeGoals: Set<string>
    lastTurnIssues: Map<string, 'interrupted' | 'failed' | 'uncertain'>
    bridgeSegmentsByKey: Map<string, string | null> | null
    sortMetricsByChat: Map<string, ChatSortMetrics>
  }
  const batchLatestMessagesStmt = db.prepare(`
    SELECT m.chat_id, m.text, m.role, m.created_at, MAX(m.row_id) AS row_id
    FROM (
      SELECT chat_id, MAX(created_at) AS max_at
      FROM messages
      WHERE bridge_staging<>${bridgeStage.hidden}
      GROUP BY chat_id
    ) lm
    JOIN messages m ON m.chat_id=lm.chat_id AND m.created_at=lm.max_at AND m.bridge_staging<>${bridgeStage.hidden}
    GROUP BY m.chat_id
  `)
  const batchUserPrefsStmt = db.prepare(
    'SELECT chat_id, last_read_seq, pinned, manual_unread FROM user_chats WHERE user_id=?'
  )
  const batchUsageStmt = db.prepare(
    'SELECT chat_id, used, context_limit AS "limit", updated_at AS updatedAt FROM chat_usage'
  )
  const batchWritableModelStmt = db.prepare(
    'SELECT chat_id, model, MAX(id) AS id FROM session_segments WHERE writable=1 GROUP BY chat_id'
  )
  const batchActiveGoalsStmt = db.prepare(
    "SELECT chat_id FROM goals WHERE status='active'"
  )
  const batchBridgeSegmentsStmt = db.prepare(
    'SELECT source_id, chat_id, native_id FROM session_segments WHERE source_id IS NOT NULL'
  )
  function loadChatSummaryBatch(chats: readonly Chat[], userId: string): ChatSummaryBatch {
    const chatIds = chats.map(chat => chat.id)
    const latestByChat = new Map<string, { text: string; role: string; created_at: number }>()
    for (const row of batchLatestMessagesStmt.all() as { chat_id: string; text: string; role: string; created_at: number }[]) {
      latestByChat.set(row.chat_id, row)
    }
    const prefsByChat = new Map<string, { last_read_seq: number; pinned: number; manual_unread: number }>()
    const seenSeqByChat = new Map<string, number>()
    for (const row of batchUserPrefsStmt.all(userId) as { chat_id: string; last_read_seq: number; pinned: number; manual_unread: number }[]) {
      prefsByChat.set(row.chat_id, row)
      seenSeqByChat.set(row.chat_id, Number(row.last_read_seq ?? 0))
    }
    const countsByChat = batchMessageCounts(db, userId, chatIds, seenSeqByChat)
    const usageByChat = new Map<string, ChatSummary['usage']>()
    for (const row of batchUsageStmt.all() as ({ chat_id: string } & NonNullable<ChatSummary['usage']>)[]) {
      usageByChat.set(row.chat_id, { used: row.used, limit: row.limit, updatedAt: row.updatedAt })
    }
    const machineModelByChat = new Map<string, string | null>()
    for (const row of batchWritableModelStmt.all() as { chat_id: string; model: string | null }[]) {
      machineModelByChat.set(row.chat_id, typeof row.model === 'string' ? row.model : null)
    }
    const activeGoals = new Set<string>()
    for (const row of batchActiveGoalsStmt.all() as { chat_id: string }[]) {
      activeGoals.add(row.chat_id)
    }
    const lastTurnIssues = allLastTurnIssues(db)
    let bridgeSegmentsByKey: Map<string, string | null> | null = null
    if (bridgeChatIds.size > 0) {
      bridgeSegmentsByKey = new Map()
      for (const row of batchBridgeSegmentsStmt.all() as { source_id: string; chat_id: string; native_id: string | null }[]) {
        bridgeSegmentsByKey.set(`${row.source_id}\0${row.chat_id}`, row.native_id)
      }
    }
    const sortMetricsByChat = getSortMetrics(chatIds, userId)
    return {
      latestByChat,
      prefsByChat,
      countsByChat,
      usageByChat,
      machineModelByChat,
      activeGoals,
      lastTurnIssues,
      bridgeSegmentsByKey,
      sortMetricsByChat
    }
  }
  const resolveBridgePrefs = (chat: Chat, batch?: ChatSummaryBatch) => {
    if (!batch) return queue.bridgePrefs(chat)
    let bridgeNativeId: string | undefined
    if (bridgeChatIds.has(chat.id)) {
      for (const source of config.sources) {
        if (source.chatId !== chat.id || !source.bridgeSendCommand) continue
        const nativeId = source.nativeId ?? batch.bridgeSegmentsByKey?.get(`${source.id}\0${source.chatId}`) ?? undefined
        if (typeof nativeId === 'string') { bridgeNativeId = nativeId; break }
      }
    }
    const bridgeAvailable = bridgeNativeId !== undefined
    const bridgeEnabled = bridgeAvailable && chat.bridge_enabled !== 0
    return { bridgeAvailable, bridgeEnabled, bridgeNativeId }
  }
  function summary(chat: Chat, account: UserAccount, sortMetrics?: ChatSortMetrics, batch?: ChatSummaryBatch): ChatSummary {
    const user = account.id
    const profile = config.profiles[chat.profile_id]
    const latest = batch
      ? batch.latestByChat.get(chat.id)
      : db.prepare(`SELECT text,role,created_at FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden}
      ORDER BY created_at DESC,row_id DESC LIMIT 1`).get(chat.id)
    const prefs = batch
      ? batch.prefsByChat.get(chat.id)
      : db.prepare('SELECT last_read_seq,pinned,manual_unread FROM user_chats WHERE user_id=? AND chat_id=?').get(user, chat.id)
    const seenSeq = Number(prefs?.last_read_seq ?? 0)
    const manualUnread = Boolean(prefs?.manual_unread)
    const counts = batch
      ? (batch.countsByChat.get(chat.id) ?? { unread_count: 0, question_count: 0 })
      : messageCounts(db, chat.id, seenSeq)
    const metrics = sortMetrics ?? batch?.sortMetricsByChat.get(chat.id) ?? getSortMetric(chat.id, user)
    const usage = batch
      ? batch.usageByChat.get(chat.id)
      : db.prepare(`SELECT used,context_limit AS "limit",updated_at AS updatedAt FROM chat_usage WHERE chat_id=?`)
        .get(chat.id) as ChatSummary['usage'] | undefined
    const actualModel = batch
      ? (batch.machineModelByChat.get(chat.id) ?? null)
      : (() => {
        const machine = db.prepare('SELECT model FROM session_segments WHERE chat_id=? AND writable=1 ORDER BY id DESC LIMIT 1').get(chat.id)
        return typeof machine?.model === 'string' ? machine.model : null
      })()
    const progress = queue.progress(chat.id)
    const processState = queue.state(chat.id)
    const { bridgeAvailable, bridgeEnabled, bridgeNativeId } = resolveBridgePrefs(chat, batch)
    const external = legacyStatuses.get(bridgeNativeId ?? '')
    const externalItems = external?.delegateItems
    const localRuns = queue.liveDelegates(chat.id)
    const finished = externalItems?.some(run => run.status === 'running')
      ? db.prepare("SELECT 1 FROM delegates WHERE chat_id=? AND id=? AND status<>'running'") : undefined
    const visibleExternal = externalItems?.filter(run => !localRuns?.has(run.id) &&
      (run.status !== 'running' || !finished?.get(chat.id, run.id)))
    const localItems = localRuns?.size ? storedDelegates(chat.id, true).filter(run => localRuns.has(run.id))
      .map(({ id, title, startedAt, detail, task }) => {
        const externalRun = externalItems?.find(run => run.id === id)
        const summary = externalRun?.summary?.trim() || detail || (task && visibleMessageText(task)) || title
        return { ...externalRun, id, title, startedAt, status: 'running' as const, summary }
      }) : []
    const delegateItems = localItems.length ? [...localItems, ...(visibleExternal ?? [])] : visibleExternal
    const delegates = (localRuns?.size ?? 0) + (visibleExternal
      ? visibleExternal.filter(run => run.status === 'running').length
      : external?.delegates ?? 0)
    const liveStatus: LiveStatus = progress
      ? { state: 'running', label: progress.action, action: progress.action, startedAt: progress.startedAt,
        stepCount: progress.stepCount, activeToolCount: progress.activeToolCount }
      : (bridgeEnabled ? external : undefined) ?? (processState === 'asleep' ? { state: 'stopped', label: 'Остановился' }
        : { state: 'idle', label: 'Ожидает' })
    return { id: chat.id, title: chat.title, profileId: chat.profile_id, profileLabel: profile?.label ?? chat.profile_id,
      model: chat.selected_model ?? profile?.model ?? null, actualModel, effort: chat.effort ?? profile?.effort ?? null, updatedAt: chat.updated_at,
      preview: visibleMessageText(String(latest?.text ?? '')).slice(0, 240), progress, usage: usage ?? null,
      activeGoal: batch ? batch.activeGoals.has(chat.id) : getGoal(chat.id)?.status === 'active', pinned: Boolean(chat.pinned_at || prefs?.pinned),
      folder: chat.owner === user ? chat.folder : null, sortOrder: chat.sort_order, owner: chat.owner === user, canManage: account.role !== 'viewer' && (chat.owner === user || account.role === 'admin'), archived: Boolean(chat.archived),
      bridgeAvailable, bridgeEnabled, liveStatus: { ...liveStatus,
        ...(bridgeEnabled && external?.queuedItems && { queuedItems: external.queuedItems }),
        ...(bridgeEnabled && external?.queuePaused !== undefined && { queuePaused: external.queuePaused }),
        ...((delegates > 0 || external?.delegates !== undefined) && { delegates }), ...(delegateItems && { delegateItems }) },
      routerLocked: Boolean(chat.router_locked), pinned_at: chat.pinned_at, seenSeq, unread: counts.unread_count > 0 || manualUnread, manual_unread: manualUnread, ...counts,
      ...metrics,
      lastTurnIssue: batch ? (batch.lastTurnIssues.get(chat.id) ?? null) : lastTurnIssue(db, chat.id),
      sleeping: processState === 'asleep', processState, driver: profile?.driver ?? 'agy', approvals: queue.approvals(chat.id),
      canPauseGoal: chatCapabilities(chat)?.goalPause ?? !chatCapabilities(chat)?.nativeGoal,
      images: chatCapabilities(chat)?.images ?? false }
  }
  app.get('/api/health', async request => {
    const account = request.cockpitAuth?.account
    return { status: 'ok', stage: 3, ...(account && { user: account.id, displayName: account.displayName }) }
  })
  app.get('/api/tts/providers', async () => tts.list())
  app.post('/api/tts/providers', async (request, reply) => {
    admin(request)
    const fields = ttsFields(body(request))
    if (!fields.name || !fields.kind) throw new HttpError(400, 'Specify a TTS provider name and kind')
    const provider = ttsStorage.create({ ...fields, name: fields.name, kind: fields.kind })
    return reply.code(201).send(await tts.info(provider))
  })
  app.patch('/api/tts/providers/:id', async request => {
    admin(request)
    const { id } = param(request)
    if (tts.isConfigured(id)) throw new HttpError(403, 'Сервис задан в конфигурации')
    const provider = ttsStorage.update(id, ttsFields(body(request)))
    if (!provider) throw new HttpError(404, 'Сервис озвучки не найден')
    return tts.info(provider)
  })
  app.delete('/api/tts/providers/:id', async request => {
    admin(request)
    const { id } = param(request)
    if (tts.isConfigured(id)) throw new HttpError(403, 'Сервис задан в конфигурации')
    if (!ttsStorage.delete(id)) throw new HttpError(404, 'Сервис озвучки не найден')
    return { deleted: true }
  })
  app.post('/api/tts/speak', async (request, reply) => {
    const data = body(request)
    const speech = await tts.speak({
      text: string(data.text, 256 * 1024),
      providerId: data.providerId === undefined ? undefined : string(data.providerId, 4096),
      voice: data.voice === undefined ? undefined : string(data.voice, 4096).trim(),
      speed: data.speed === undefined ? undefined : ttsSpeed(data.speed)
    }, AbortSignal.timeout(45_000))
    if (speech.kind === 'browser') return speech
    return reply.type(speech.contentType ?? 'audio/mpeg').send(speech.audio)
  })
  app.get('/api/auth/me', async request => {
    const { account, viaProxy } = auth(request)
    return userRoleProfile(account, viaProxy)
  })
  app.post('/api/auth/login', async (request, reply) => {
    const data = body(request)
    const { user, token } = users.login(string(data.username, 128, true).trim(), string(data.password, 1024, true))
    users.logout(cookieToken(request))
    hub.notify()
    setSessionCookie(reply, secure(request), token)
    return userRoleProfile(user, false)
  })
  app.post('/api/auth/logout', async (request, reply) => {
    users.logout(cookieToken(request))
    hub.notify()
    setSessionCookie(reply, secure(request))
    return { loggedOut: true, proxyAvailable: Boolean(proxyUsername(request)) }
  })
  app.get('/api/users', async request => {
    admin(request)
    return users.list()
  })
  app.post('/api/users', async (request, reply) => {
    admin(request)
    const data = body(request)
    const user = users.create({ username: username(data.username), displayName: string(data.displayName, 160).trim(),
      password: string(data.password, 1024), role: role(data.role), allowedChats: chatGrants(data.allowedChats ?? 'all') })
    return reply.code(201).send(user)
  })
  app.patch('/api/users/:id', async request => {
    admin(request)
    const data = body(request)
    const patch: UserPatch = {}
    if (data.displayName !== undefined) patch.displayName = string(data.displayName, 160).trim()
    if (data.role !== undefined) patch.role = role(data.role)
    if (data.allowedChats !== undefined) patch.allowedChats = chatGrants(data.allowedChats)
    if (data.password !== undefined) patch.password = string(data.password, 1024)
    if (data.disabled !== undefined) patch.disabled = flag(data.disabled)
    const user = users.update(param(request).id, patch)
    hub.disconnectUser(user.id)
    return user
  })
  app.delete('/api/users/:id', async request => {
    admin(request)
    const { id } = param(request)
    users.delete(id)
    hub.disconnectUser(id)
    return { deleted: true }
  })
  const profilesFor = (account: UserAccount) => Object.values(config.profiles)
    .filter(profile => !profile.users || profile.users.includes(account.username))
  app.get('/api/profiles', async request => {
    const user = identity(request)
    const profiles = profilesFor(auth(request).account)
    await quotas.refresh(profiles)
    return profiles.map(profile => {
      const { id, label, driver, model, effort } = profile
      const base = capabilities.get(id)
      const imported = config.sources.filter(source => source.owner === user && source.profileId === id).map(source => source.model)
        .filter((model): model is string => Boolean(model))
      const catalog = [...new Set([...(profile.models.length ? profile.models.map(entry => entry.id) : [model ?? null]), ...imported])]
      return { id, label, driver, model: model ?? null, effort: effort ?? null,
        account: quotas.account(id, queue.account(id), true),
        models: catalog.map(id => ({ id, capabilities: modelCapabilities(profile, id, base) })) }
    })
  })
  app.get('/api/chats', async request => {
    const { account } = auth(request)
    const visible = (db.prepare('SELECT * FROM chats WHERE deleted_at IS NULL ORDER BY sort_order ASC,updated_at DESC,id').all() as Chat[])
      .filter(chat => canRead(account, chat))
    const batch = loadChatSummaryBatch(visible, account.id)
    return visible.map(chat => summary(chat, account, undefined, batch))
  })
  app.get('/api/chats/:id', async request => {
    const { chat } = requireChat(request)
    return summary(chat, auth(request).account)
  })
  app.post('/api/chats', async (request, reply) => {
    const { account } = auth(request)
    const data = body(request)
    const title = string(data.title, 160).trim()
    const profileId = string(data.profileId ?? 'default', 100)
    const rawCwd = data.cwd === undefined || data.cwd === null ? '' : string(data.cwd, 500).trim()
    let cwd: string | null = null
    if (rawCwd) {
      try {
        const canonical = await realpath(rawCwd)
        if (!(await stat(canonical)).isDirectory()) throw new Error('not dir')
        cwd = canonical
      } catch { throw new HttpError(400, 'Invalid working directory') }
    }
    const profiles = profilesFor(account)
    if (!profiles.some(profile => profile.id === profileId)) throw new HttpError(404, 'Profile not found')
    const snapshot = profileId === 'default' && config.profiles[profileId].driver === 'agy'
      ? await agyFailover.snapshot() : undefined
    const chat = transaction(db, () => {
      const selected = snapshot && agyFailover.isEnabled() ? selectInitialAgyProfile({ ...snapshot, profiles,
        fallbackProfileId: profileId, chatLoadByProfile: agyChatLoad(db), limits: agyFailover.limits }) : profileId
      const chat = createChat(db, { owner: account.id, title, profileId: selected, cwd })
      hub.append(chat.id, 'chat', {})
      return chat
    })
    hub.notify()
    return reply.code(201).send(summary(chat, account))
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
        if (!canRead(auth(request).account, chat)) throw new HttpError(404, 'Chat not found')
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
    if (folder && !ownsFolder.get(folder, chat.owner)) {
      throw new HttpError(404, 'Folder not found')
    }
    const pinnedAt = data.pinned === undefined ? chat.pinned_at : flag(data.pinned) ? chat.pinned_at ?? Date.now() : null
    const archived = data.archived === undefined ? chat.archived : Number(flag(data.archived))
    const routerLocked = data.routerLocked === undefined ? chat.router_locked : Number(flag(data.routerLocked))
    transaction(db, () => {
      const position = folder === chat.folder ? chat.sort_order : Number(nextPosition.get(chat.owner, folder)!.position)
      db.prepare('UPDATE chats SET title=?,folder=?,sort_order=?,pinned_at=?,archived=?,router_locked=? WHERE id=?')
        .run(title, folder, position, pinnedAt, archived, routerLocked, chat.id)
      if (data.pinned !== undefined) db.prepare('UPDATE user_chats SET pinned=0 WHERE chat_id=? AND user_id=?').run(chat.id, user)
      hub.append(chat.id, 'chat', {})
    })
    hub.notify()
    return summary(chatById(db, chat.id)!, auth(request).account)
  })
  app.delete('/api/chats/:id', async request => {
    const { chat } = ownChat(request)
    queue.deleteChat(chat.id)
    return { deleted: true }
  })
  function routeSettings(account: UserAccount, data: Record<string, unknown>, chat?: Chat) {
    const profileId = string(data.profileId, 100)
    const profile = profilesFor(account).find(profile => profile.id === profileId)
    if (!profile) throw new HttpError(404, 'Profile not found')
    const model = data.model === undefined && chat?.profile_id === profileId ? chat.selected_model
      : data.model === null || (data.model === undefined && chat) ? null : string(data.model, 160)
    if (model && model !== profile.model && model !== (chat?.profile_id === profileId ? chat.selected_model : null) &&
      !profile.models.some(entry => entry.id === model) &&
      !config.sources.some(source => source.chatId === chat?.id && source.profileId === profileId && source.model === model)) {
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
    const { chat } = ownChat(request)
    const data = body(request)
    const { profileId, model, effort } = routeSettings(auth(request).account, data, chat)
    const routerLocked = data.routerLocked === undefined ? undefined : flag(data.routerLocked)
    const nextEffort = routerLocked !== undefined && data.effort === undefined ? undefined : effort
    await queue.changeProfile(chat.id, profileId, nextEffort, model, data.carryContext !== false, routerLocked)
    return summary(chatById(db, chat.id)!, auth(request).account)
  })
  app.post('/api/models/bulk', async request => {
    const user = identity(request)
    const { account } = auth(request)
    const data = body(request)
    const { profileId, model, effort } = routeSettings(account, data)
    const ids = data.chatIds === undefined ? db.prepare(`SELECT c.id FROM chats c
      WHERE (? OR c.owner=?) AND c.deleted_at IS NULL AND c.archived=0 AND c.pinned_at IS NULL AND NOT EXISTS
      (SELECT 1 FROM user_chats p WHERE p.chat_id=c.id AND p.user_id=c.owner AND p.pinned=1)
      ORDER BY c.id`).all(Number(account.role === 'admin'), user).map(row => String(row.id)) : (() => {
        if (!Array.isArray(data.chatIds)) throw new HttpError(400, 'Expected chatIds array')
        return [...new Set(data.chatIds.map(id => string(id, 200)))]
      })()
    for (const id of ids) {
      const chat = chatById(db, id)
      if (!canRead(account, chat) || (account.role !== 'admin' && chat.owner !== user)) throw new HttpError(404, 'Chat not found')
    }
    return queue.changeProfiles(ids, profileId, effort, model, data.carryContext !== false, true)
  })
  app.post('/api/chats/:id/restart', async request => {
    const { chat } = ownChat(request)
    await queue.restart(chat.id)
    return { restarted: true }
  })
  app.patch('/api/chats/:id/prefs', async request => {
    const { chat } = ownChat(request)
    const value = body(request).bridgeEnabled
    const enabled = value === 0 || value === 1 ? value : Number(flag(value))
    transaction(db, () => {
      db.prepare('UPDATE chats SET bridge_enabled=? WHERE id=?').run(enabled, chat.id)
      hub.append(chat.id, 'chat', {})
    })
    hub.notify()
    return summary(chatById(db, chat.id)!, auth(request).account)
  })
  app.put('/api/chats/:id/preferences', async request => {
    const { chat, user } = requireChat(request)
    const data = body(request)
    if (data.pinned !== undefined) writable(request)
    transaction(db, () => {
      updateUserChatPreferences(db, user, chat.id, {
        seen: data.seen === true,
        pinned: typeof data.pinned === 'boolean' ? data.pinned : undefined
      })
      hub.append(chat.id, 'chat', {}, user)
    })
    hub.notify()
    return summary(chat, auth(request).account)
  })
  app.post('/api/chats/:id/unread', async request => {
    const { chat, user } = requireChat(request)
    const unread = flag(body(request).unread)
    transaction(db, () => {
      setManualUnread(db, user, chat.id, unread)
      hub.append(chat.id, 'chat', {}, user)
    })
    hub.notify()
    return summary(chat, auth(request).account)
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
      before === undefined ? undefined : integer(Number(string(before, 20))), identity(request))
  })
  app.get('/api/chats/:id/queue', async request => {
    const { chat, user } = requireChat(request)
    return queue.snapshot(chat.id, user, auth(request).account.role === 'admin')
  })
  app.post('/api/chats/:id/queue/pause', async request => {
    const { chat, user } = requireChat(request)
    queue.pause(chat.id, flag(body(request).paused))
    return queue.snapshot(chat.id, user, auth(request).account.role === 'admin')
  })
  app.patch('/api/chats/:id/queue/:ticket', async request => {
    const { chat, user } = requireChat(request)
    return queue.updateWaiting(chat.id, user, param(request).ticket, string(body(request).text, 100_000, true), auth(request).account.role === 'admin')
  })
  app.delete('/api/chats/:id/queue/:ticket', async request => {
    const { chat, user } = requireChat(request)
    return queue.updateWaiting(chat.id, user, param(request).ticket, undefined, auth(request).account.role === 'admin')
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
  app.get<{ Reply: HistoryPage }>('/api/chats/:id/messages', async request => {
    const { chat, user } = requireChat(request)
    const { cursor, after, anchor, afterSeq, limit } = query(request)
    const seenSeq = seenSequence(db, user, chat.id)
    const anchorId = anchor ? string(anchor, 200) : afterSeq !== undefined && !cursor && !after
      ? firstMessageAfter(db, chat.id, integer(Number(afterSeq))) : undefined
    const page = history(db, chat.id, Math.max(1, integer(limit === undefined ? 50 : Number(limit), 100)),
      cursor && string(cursor, 200), anchorId, after && string(after, 200))
    return { ...page, seenSeq, ...(anchorId && { anchorId }) }
  })
  app.post('/api/chats/:id/messages', async (request, reply) => {
    const { chat, user } = requireChat(request)
    const data = body(request)
    const quoteId = data.quote && typeof data.quote === 'object' ? (data.quote as { messageId?: unknown }).messageId : data.quoteId
    const sender = attribution(request, data)
    const receipt = queue.enqueue(chat.id, user, { text: string(data.text ?? '', 100_000, true),
      clientMessageId: string(data.clientMessageId, 200), attachments: attachments(data.attachments),
      attribution: sender,
      quote: quoteId ? quoteFor(db, chat.id, string(quoteId, 200)) : null,
      urgent: data.urgent === undefined ? false : flag(data.urgent),
      draftRevision: data.draftRevision === undefined ? undefined : integer(data.draftRevision) })
    if (sender.senderKind === 'human') {
      const changed = db.prepare('UPDATE user_chats SET manual_unread=0 WHERE user_id=? AND chat_id=? AND manual_unread=1').run(user, chat.id).changes
      if (changed > 0) {
        hub.append(chat.id, 'chat', {}, user)
        hub.notify()
      }
    }
    return reply.code(202).send(receipt.bridged ? { ...receipt, message: messageById(db, receipt.messageId) } : receipt)
  })
  app.post('/api/chats/:id/stop', async request => {
    const { chat } = requireChat(request)
    const ticket = string(body(request).ticket, 100)
    if (!await queue.stop(chat.id, ticket)) throw new HttpError(409, 'Turn is no longer active')
    return { stopped: true, ticket }
  })
  app.get('/api/chats/:id/probe', async request => {
    const { chat } = requireChat(request)
    const info = queue.processInfo(chat.id)
    if (!info) return null
    return probeProcessAsync(info)
  })
  app.post('/api/chats/:id/retry/:ticket', async (request, reply) => {
    const { chat, user } = requireChat(request)
    const receipt = queue.retry(chat.id, user, param(request).ticket, request.body ? body(request).confirm === true : false, auth(request).account.role === 'admin')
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
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new HttpError(403, 'Absolute file path required')
    const { account } = auth(request)
    if (account.role !== 'admin' && account.allowedChats !== 'all') {
      const reference = new RegExp(`file://[^\\s<>()"'\\x60]+|${absoluteFilePath.source}`, 'gu')
      const candidates = db.prepare(`SELECT c.id,c.owner,m.text,m.sender_source AS senderSource
        FROM messages m JOIN chats c ON c.id=m.chat_id WHERE c.deleted_at IS NULL AND m.bridge_staging<>${bridgeStage.hidden}
        AND (instr(m.text,?)>0 OR instr(m.text,'file://')>0 OR m.sender_source=?)`)
        .iterate(path, path) as Iterable<Pick<Chat, 'id' | 'owner'> & { text: string; senderSource: string | null }>
      let linked = [...bridgeChatIds].some(id => {
        const chat = chatById(db, id)
        return canRead(account, chat) && legacyStatus(chat)?.delegateItems?.some(run => run.logPath === path)
      })
      for (const chat of candidates) {
        if (linked) break
        if (!canAccessChat(account, chat)) continue
        if (chat.senderSource === path || Array.from(chat.text.matchAll(reference)).some(([link]) => {
          const resolved = link.startsWith('file://') ? fileLinkPath(link) : link
          return resolved === path || resolved?.replace(/[.,!?;:]+$/, '') === path
        })) {
          linked = true
          break
        }
      }
      if (!linked) throw new HttpError(404, 'File not found')
    }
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
      if (account.role !== 'admin') {
        const dataRoot = await fileRealpath(config.dataDir)
        if (dataRoot && dirname(opened) === dataRoot && [databaseName, ...['-wal', '-shm', '-journal'].map(suffix =>
          databaseName + suffix)].includes(basename(opened))) throw new HttpError(404, 'File not found')
      }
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
    return files.info(user, param(request).id, chat => canAccessChat(auth(request).account, chat))
  })
  app.get('/api/attachments/:id', async (request, reply) => {
    const user = identity(request)
    const file = await files.get(user, param(request).id, chat => canAccessChat(auth(request).account, chat))
    if (file.name) {
      const name = encodeURIComponent(file.name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)
      void reply.header('Content-Disposition', `attachment; filename*=UTF-8''${name}`)
    }
    return reply.type(file.mime).header('Content-Length', file.size).header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff').send(file.stream)
  })
  app.get('/api/chats/:id/goal', async request => {
    const { chat } = requireChat(request)
    return query(request).refresh === '1' && auth(request).account.role !== 'viewer' ? queue.goal(chat.id, { type: 'get' }, Boolean(chatCapabilities(chat)?.nativeGoal))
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
  app.get('/api/chats/:id/delegates', async request => {
    const { chat } = requireChat(request)
    const runs = new Map<string, DelegateRun>(legacyStatus(chat)?.delegateItems?.map(run => [run.id, run]))
    for (const { task, ...run } of storedDelegates(chat.id)) {
      const external = runs.get(run.id)
      const summary = external?.summary?.trim() || run.detail || (task && visibleMessageText(task))
      runs.set(run.id, { ...external, ...run, ...(summary && { summary }) })
    }
    return [...runs.values()].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') ||
      (b.startedAt ?? 0) - (a.startedAt ?? 0))
  })
  app.post('/api/sessions/:id/queue', async (request, reply) => {
    const { chat, user } = requireChat(request, true)
    const key = request.headers['idempotency-key']
    const data = body(request)
    return reply.code(202).send(enqueueMail(queue, chat.id, user, data, typeof key === 'string' ? key : undefined,
      value => string(value, 100_000), attribution(request, data)))
  })
  app.get('/ws', { websocket: true }, (socket, request) => {
    const { account, viaProxy } = auth(request)
    const value = query(request).sinceSeq
    const since = value === undefined ? undefined : Number(value)
    const currentAccount = () => {
      const current = viaProxy ? users.get(account.id) : users.session(cookieToken(request))
      return current?.id === account.id && current.disabledAt === null ? current : undefined
    }
    hub.subscribe(socket, account.id, currentAccount, (current, id, type) => {
      const chat = chatById(db, id)
      return type === 'chat_deleted' ? Boolean(chat && canAccessChat(current, chat)) : canRead(current, chat)
    }, since !== undefined && Number.isSafeInteger(since) && since >= 0 ? since : undefined)
  })
  const types: Record<string, string> = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' }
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
  app.get('/sessions', async (_req, reply) => reply.header('Cache-Control', 'private, no-store').redirect('/', 302))
  app.get('/sessions/:id', async (request, reply) => {
    const resolved = resolveAuth(request)
    const chat = resolved ? resolveSession(db, (request.params as { id: string }).id) : undefined
    const target = chat && resolved && canRead(resolved.account, chat) ? `/?chat=${encodeURIComponent(chat.id)}` : '/'
    return reply.header('Cache-Control', 'private, no-store').redirect(target, 302)
  })
  for (const file of ['manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
    app.get('/' + file, async (_req, reply) => {
      const asset = await staticFile(file)
      const cacheControl = file === 'sw.js' ? 'no-cache, no-store, must-revalidate' : 'no-cache'
      return reply.type(asset.mime).header('Cache-Control', cacheControl).send(asset.stream)
    })
  }
  app.get('/assets/*', async (request, reply) => {
    const asset = await staticFile(join('assets', (request.params as { '*': string })['*']))
    return reply.type(asset.mime).header('Cache-Control', 'public, max-age=31536000, immutable').send(asset.stream)
  })
  app.addHook('preClose', async () => { hub.close() })
  const loopDelay = monitorEventLoopDelay({ resolution: 20 })
  loopDelay.enable()
  const loopDelayTimer = setInterval(() => {
    const maxMs = loopDelay.max / 1e6
    const p99Ms = loopDelay.percentile(99) / 1e6
    loopDelay.reset()
    if (Number.isFinite(maxMs) && maxMs > 1000) {
      console.warn(`Event loop stall detected: max=${Math.round(maxMs)}ms p99=${Math.round(p99Ms)}ms wsClients=${hub.clientCount}`)
    }
  }, 60_000).unref()
  const statusTimer = config.legacyStatusCommand
    ? setInterval(pollLegacyStatus, Math.max(3000, config.legacyPollIntervalMs)).unref() : undefined
  app.addHook('onClose', async () => {
    scheduler.close()
    clearInterval(loopDelayTimer)
    loopDelay.disable()
    clearInterval(statusTimer)
    statusAbort.abort()
    await Promise.all([queue.close(), legacy.close(), quotas.close(), statusPoll])
    db.close()
  })
  legacy.start()
  pollLegacyStatus()
  queue.recover()
  scheduler.start()
  return { app, db, queue, scheduler }
}

async function main() {
  const config = loadConfig()
  const { app, queue } = await createServer(config)
  await app.listen({ host: config.host, port: config.port })
  console.log(`Cockpit Lite listening at ${app.listeningOrigin}`)
  const close = () => {
    queue.prepareRestartRecovery()
    void app.close().catch(() => { process.exitCode = 1 })
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Startup failed')
    process.exitCode = 1
  })
}
