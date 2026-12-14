import { randomUUID } from 'node:crypto'
import { bridgeStage, type Db } from './db.js'
import type { AttachmentInfo, Draft, HistoryMessage, HistoryPage, JumpMode, Quote, QueueStatus, Receipt, Sender, TurnOutcome, UserAccount } from '../shared/protocol.js'
import { classifySender, visibleMessageText } from './senders.js'
import { HttpError } from '../core/errors.js'

export type Chat = { id: string; title: string; owner: string; profile_id: string; updated_at: number; effort: string | null; selected_model: string | null; folder: string | null; sort_order: number; pinned_at: number | null; archived: number; deleted_at: number | null; queue_paused: number; router_locked: number; cwd: string | null; bridge_enabled: number | null }
export function canAccessChat(user: UserAccount, chat: { id: string; owner: string }) {
  return user.disabledAt === null && (user.role === 'admin' || user.allowedChats === 'all' ||
    (user.role === 'member' && chat.owner === user.id) || user.allowedChats.includes(chat.id))
}

export type QueueRow = {
  ticket: string; chat_id: string; author: string; client_id: string; message_id: string; input_hash: string
  bridge_source: string | null; status: QueueStatus; outcome: TurnOutcome; native_id: string | null; attempt: number; started_at: number | null
  finished_at: number | null; retry_safe: number; urgent: number
}
export type MessageRow = {
  row_id: number; id: string; role: 'user' | 'assistant'; text: string; created_at: number
  quote_id: string | null; quote_text: string | null; tool_steps: string
  author: string | null; sender_kind: Sender['senderKind'] | null; sender_label: string | null; sender_source: string | null
}
export function receipt(row: QueueRow): Receipt {
  const kinds = { queued: 'sqlite', dispatching: 'dispatch', delivered: 'native', uncertain: 'uncertain', cancelled: 'cancelled' } as const
  return { outcome: row.outcome, status: row.status, ticket: row.ticket, nativeId: row.native_id,
    sessionId: row.chat_id, clientMessageId: row.client_id, receiptKind: kinds[row.status],
    messageId: row.message_id, ...(row.bridge_source && { bridged: true }), retryRequiresConfirmation: row.status === 'uncertain' && !row.retry_safe }
}
export function chatById(db: Db, id: string) {
  return db.prepare('SELECT * FROM chats WHERE id=?').get(id) as Chat | undefined
}
export function createChat(db: Db, chat: { id?: string; title: string; owner: string; profileId: string; cwd?: string | null }) {
  const id = chat.id ?? randomUUID()
  const at = Date.now()
  db.prepare('INSERT INTO chats(id,title,owner,profile_id,cwd,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, chat.title, chat.owner, chat.profileId, chat.cwd ?? null, at, at)
  return chatById(db, id)!
}
export function updateChatFromHistory(db: Db, chatId: string) {
  db.prepare(`UPDATE chats SET updated_at=coalesce((
    SELECT max(created_at) FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden}
  ), updated_at) WHERE id=?`).run(chatId, chatId)
}

export function markImportedArchiveRead(db: Db, user: string, chatId: string, previous: number, last: number) {
  db.prepare(`INSERT INTO user_chats(user_id,chat_id,last_read_seq) VALUES (?,?,?)
    ON CONFLICT(user_id,chat_id) DO UPDATE SET last_read_seq=excluded.last_read_seq
    WHERE last_read_seq=0 OR last_read_seq=?`).run(user, chatId, last, previous)
}

export function contextLimit<T extends number | null>(used: number, limit: T, ...models: unknown[]): number | T {
  const largeContext = models.some(model => typeof model === 'string' && /deepseek|gemini/i.test(model))
  return largeContext || (used > 200_000 && (limit ?? 0) <= 200_000) ? 1_000_000 : limit
}

export function storeChatUsage(db: Db, chatId: string, used: number, reportedLimit: number | null, at: number, model?: string | null) {
  const limit = contextLimit(used, reportedLimit, model)
  db.prepare(`INSERT INTO chat_usage VALUES (?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET
    used=excluded.used,context_limit=excluded.context_limit,updated_at=excluded.updated_at`).run(chatId, used, limit, at)
  return limit
}
export function attachmentIds(db: Db, messageId: string) {
  return db.prepare('SELECT id FROM message_attachments WHERE message_id=? ORDER BY position')
    .all(messageId).map(row => String(row.id))
}
export function message(db: Db, row: MessageRow): HistoryMessage {
  const item = db.prepare('SELECT * FROM queue_items WHERE message_id=?').get(row.id) as QueueRow | undefined
  const attachmentInfo = db.prepare(`SELECT a.id,a.mime,a.size,a.name FROM message_attachments ma
    JOIN attachments a ON a.id=ma.id WHERE ma.message_id=? ORDER BY ma.position`).all(row.id) as AttachmentInfo[]
  const sender = row.sender_kind ? { senderKind: row.sender_kind, senderLabel: row.sender_label ?? undefined,
    senderSource: row.sender_source ?? undefined } : classifySender(row.role, row.text, row.author)
  return { id: row.id, seq: row.row_id, role: row.role, text: row.role === 'user' ? visibleMessageText(row.text) : row.text,
    createdAt: row.created_at, ...sender,
    quote: row.quote_id ? { messageId: row.quote_id, text: row.quote_text ?? '' } : null,
    attachments: attachmentInfo.map(file => file.id), attachmentInfo, toolSteps: JSON.parse(row.tool_steps), ...(item && { receipt: receipt(item) }) }
}
export function messageById(db: Db, id: string) {
  const row = db.prepare(`SELECT * FROM messages WHERE id=? AND bridge_staging<>${bridgeStage.hidden}`).get(id) as MessageRow | undefined
  return row && message(db, row)
}

export function seenSequence(db: Db, user: string, chatId: string) {
  return Number(db.prepare('SELECT last_read_seq FROM user_chats WHERE user_id=? AND chat_id=?').get(user, chatId)?.last_read_seq ?? 0)
}

export function setManualUnread(db: Db, user: string, chatId: string, unread: boolean) {
  if (unread) {
    db.prepare(`INSERT INTO user_chats(user_id,chat_id,manual_unread) VALUES (?,?,1)
      ON CONFLICT(user_id,chat_id) DO UPDATE SET manual_unread=1`).run(user, chatId)
  } else {
    markRead(db, user, chatId)
  }
}

const humanUnreadCondition = `m.chat_id=? AND m.bridge_staging<>${bridgeStage.hidden} AND m.role='assistant' AND trim(m.text)!='' AND m.row_id>? AND (
  m.needs_answer=1 OR COALESCE((
    SELECT u.sender_kind FROM messages u
    WHERE u.chat_id=m.chat_id AND u.bridge_staging<>${bridgeStage.hidden} AND u.role='user' AND u.row_id<m.row_id
    ORDER BY u.row_id DESC LIMIT 1
  ), 'human')='human'
)`

export function firstMessageAfter(db: Db, chatId: string, seq: number) {
  const unread = db.prepare(`SELECT m.id FROM messages m WHERE ${humanUnreadCondition} ORDER BY m.row_id LIMIT 1`).get(chatId, seq)
  if (unread) return String(unread.id)
  const row = db.prepare(`SELECT id FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden}
    AND row_id>? ORDER BY row_id LIMIT 1`).get(chatId, seq)
  return row ? String(row.id) : undefined
}

export function history(db: Db, chatId: string, limit: number, before?: string, anchor?: string, after?: string): HistoryPage {
  if ([before, anchor, after].filter(Boolean).length > 1) throw new HttpError(400, 'Choose one history cursor')
  const locate = (id: string) => {
    const key = db.prepare(`SELECT created_at,row_id FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND id=?`).get(chatId, id)
    if (!key) throw new HttpError(404, 'Message not found')
    return [Number(key.created_at), Number(key.row_id)] as const
  }
  const older = (count: number, id?: string) => (id
    ? db.prepare(`SELECT * FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND (created_at,row_id)<(?,?)
      ORDER BY created_at DESC,row_id DESC LIMIT ?`).all(chatId, ...locate(id), count)
    : db.prepare(`SELECT * FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden}
      ORDER BY created_at DESC,row_id DESC LIMIT ?`).all(chatId, count)
  ) as MessageRow[]
  const newer = (count: number, id: string, include = false) => db.prepare(`
    SELECT * FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND (created_at,row_id) ${include ? '>=' : '>'} (?,?)
    ORDER BY created_at,row_id LIMIT ?
  `).all(chatId, ...locate(id), count) as MessageRow[]
  const half = Math.floor(limit / 2)
  const rows = anchor ? [...older(half, anchor).reverse(), ...newer(limit - half, anchor, true)] :
    after ? newer(limit, after) : older(limit, before).reverse()
  const last = rows.at(-1)
  const total = Number(db.prepare(`SELECT count(*) AS count FROM messages
    WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden}`).get(chatId)?.count)
  const afterCount = last && (before || anchor || after) ? Number(db.prepare(`SELECT count(*) AS count FROM messages
    WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND (created_at,row_id)>(?,?)`)
    .get(chatId, last.created_at, last.row_id)?.count) : 0
  return { messages: rows.map(row => message(db, row)),
    cursor: rows.length && older(1, rows[0].id).length ? rows[0].id : null,
    nextCursor: afterCount && last ? last.id : null, total, afterCount }
}

export function quoteFor(db: Db, chatId: string, id: string): Quote {
  const row = db.prepare(`SELECT text,role FROM messages WHERE id=? AND chat_id=? AND bridge_staging<>${bridgeStage.hidden}`).get(id, chatId)
  if (!row) throw new HttpError(404, 'Quoted message not found')
  return { messageId: id, text: (row.role === 'user' ? visibleMessageText(String(row.text)) : String(row.text)).slice(0, 320) || 'Вложение' }
}

export function readDraft(db: Db, user: string, chatId: string): Draft {
  const row = db.prepare('SELECT * FROM drafts WHERE user_id=? AND chat_id=?').get(user, chatId)
  if (!row) return { text: '', quote: null, attachments: [], revision: 0 }
  return { text: String(row.text), quote: row.quote_id ? { messageId: String(row.quote_id), text: String(row.quote_text) } : null,
    attachments: JSON.parse(String(row.attachments)), revision: Number(row.revision) }
}
export function storeDraft(db: Db, user: string, chatId: string, draft: Draft) {
  const stored = { ...draft, revision: draft.revision + 1 }
  db.prepare(`INSERT INTO drafts VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET
    revision=excluded.revision,text=excluded.text,quote_id=excluded.quote_id,quote_text=excluded.quote_text,attachments=excluded.attachments`)
    .run(user, chatId, stored.revision, stored.text, stored.quote?.messageId ?? null, stored.quote?.text ?? null,
      JSON.stringify(stored.attachments))
  return stored
}

export function lastTurnIssue(db: Db, chatId: string): 'interrupted' | 'failed' | 'uncertain' | null {
  const row = db.prepare(`SELECT q.status, q.outcome, m.row_id AS msg_seq
    FROM queue_items q JOIN messages m ON m.id=q.message_id
    WHERE q.chat_id=? AND q.status!='cancelled'
    ORDER BY q.position DESC LIMIT 1`).get(chatId) as { status: string; outcome: string; msg_seq: number } | undefined
  if (!row) return null
  if (row.status === 'queued' || row.status === 'dispatching' || row.outcome === 'completed' || row.outcome === 'pending') return null
  const answered = db.prepare(`SELECT 1 FROM messages
    WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND role='assistant' AND trim(text)!='' AND row_id>? LIMIT 1`)
    .get(chatId, row.msg_seq)
  if (answered) return null
  if (row.status === 'uncertain') return 'uncertain'
  if (row.outcome === 'failed') return 'failed'
  if (row.outcome === 'interrupted') return 'interrupted'
  return null
}

export function messageCounts(db: Db, chatId: string, lastReadSeq: number) {
  return db.prepare(`SELECT
    (SELECT count(*) FROM messages m WHERE ${humanUnreadCondition}) AS unread_count,
    (SELECT count(*) FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND needs_answer=1
      AND row_id > COALESCE((
        SELECT MAX(h.row_id) FROM messages h WHERE h.chat_id=?
          AND h.role='user' AND COALESCE(h.sender_kind, 'human')='human'
      ), 0)) AS question_count`)
    .get(chatId, lastReadSeq, chatId, chatId) as { unread_count: number; question_count: number }
}

export type ChatSortMetrics = {
  oldestQuestionAt: number | null
  lastTurnByHuman: boolean
  lastHumanAt: number | null
  humanScore: number
}

export type BaseChatSortMetrics = {
  oldestQuestionAt: number | null
  lastTurnByHuman: boolean
  lastHumanAt: number | null
  baseHumanScore: number
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const UTC_PLUS_3_MS = 3 * HOUR_MS
const SESSION_WINDOW_MS = 14 * DAY_MS
const HABIT_WINDOW_MS = 7 * DAY_MS
const SESSION_HALF_LIFE_DAYS = 1.5
const RECENCY_BOOST_WEIGHT = 3.0
const RECENCY_HALF_LIFE_HOURS = 12
const HABIT_DAY_WEIGHT = 0.6
const SEEN_BOOST_WEIGHT = 1.2
const SEEN_HALF_LIFE_HOURS = 6
const CLICK_BOOST_WEIGHT = 0.4
const CLICK_SCORE_CAP = 5
const CLICK_COOLDOWN_MS = 5 * 60_000
const CLICK_SCORE_HALF_LIFE_DAYS = 3

export function roundHumanScore(value: number): number {
  return Math.round(value * 1000) / 1000
}

export function updateUserChatPreferences(
  db: Db,
  user: string,
  chatId: string,
  prefs: { seen?: boolean; pinned?: boolean },
  now = Date.now()
) {
  const old = db.prepare(
    'SELECT pinned,seen_at,last_read_seq,click_score,click_at,manual_unread FROM user_chats WHERE user_id=? AND chat_id=?'
  ).get(user, chatId) as {
    pinned: number
    seen_at: number
    last_read_seq: number
    click_score: number
    click_at: number
    manual_unread: number
  } | undefined

  const latest = prefs.seen === true
    ? db.prepare(`SELECT max(row_id) AS seq FROM messages
      WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden}`).get(chatId)
    : undefined
  const seen = prefs.seen === true ? now : Number(old?.seen_at ?? 0)
  const seq = prefs.seen === true ? Number(latest?.seq ?? 0) : Number(old?.last_read_seq ?? 0)
  const pinned = typeof prefs.pinned === 'boolean' ? Number(prefs.pinned) : Number(old?.pinned ?? 0)
  const manualUnread = prefs.seen === true ? 0 : Number(old?.manual_unread ?? 0)

  let clickScore = Number(old?.click_score ?? 0)
  let clickAt = Number(old?.click_at ?? 0)
  if (prefs.seen === true && (clickAt === 0 || now - clickAt >= CLICK_COOLDOWN_MS)) {
    const decayed = clickAt > 0
      ? clickScore * Math.pow(2, -Math.max(0, (now - clickAt) / DAY_MS) / CLICK_SCORE_HALF_LIFE_DAYS)
      : clickScore
    clickScore = decayed + 1
    clickAt = now
  }

  db.prepare(`INSERT INTO user_chats(user_id,chat_id,seen_at,pinned,last_read_seq,click_score,click_at,manual_unread) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,chat_id) DO UPDATE SET pinned=excluded.pinned,seen_at=excluded.seen_at,
    last_read_seq=excluded.last_read_seq,click_score=excluded.click_score,click_at=excluded.click_at,manual_unread=excluded.manual_unread`)
    .run(user, chatId, seen, pinned, seq, clickScore, clickAt, manualUnread)

  return { seenAt: seen, pinned: Boolean(pinned), lastReadSeq: seq, clickScore, clickAt }
}

export function markRead(db: Db, user: string, chatId: string, now = Date.now()) {
  return updateUserChatPreferences(db, user, chatId, { seen: true }, now)
}

export function userChatBoost(seenAt: number, clickScore: number, clickAt: number, now: number): number {
  let boost = 0
  if (seenAt > 0) {
    const seenAgeHours = Math.max(0, (now - seenAt) / HOUR_MS)
    boost += SEEN_BOOST_WEIGHT * Math.pow(2, -seenAgeHours / SEEN_HALF_LIFE_HOURS)
  }
  if (clickScore > 0) {
    const clickAgeDays = clickAt > 0 ? Math.max(0, (now - clickAt) / DAY_MS) : 0
    const decayedClickScore = clickScore * Math.pow(2, -clickAgeDays / CLICK_SCORE_HALF_LIFE_DAYS)
    boost += CLICK_BOOST_WEIGHT * Math.min(decayedClickScore, CLICK_SCORE_CAP)
  }
  return boost
}

type SortMetricStmts = {
  lastUser: ReturnType<Db['prepare']>
  lastHuman: ReturnType<Db['prepare']>
  recentHuman: ReturnType<Db['prepare']>
  questions: ReturnType<Db['prepare']>
  userChatsByUser: ReturnType<Db['prepare']>
  userChatSingle: ReturnType<Db['prepare']>
}
const sortMetricStmtsCache = new WeakMap<Db, SortMetricStmts>()
function getSortMetricStmts(db: Db): SortMetricStmts {
  let stmts = sortMetricStmtsCache.get(db)
  if (!stmts) {
    stmts = {
      lastUser: db.prepare(
        `SELECT sender_kind FROM messages
         WHERE chat_id=? AND role='user' AND bridge_staging<>${bridgeStage.hidden}
         ORDER BY row_id DESC LIMIT 1`
      ),
      lastHuman: db.prepare(
        `SELECT row_id, created_at FROM messages
         WHERE chat_id=? AND role='user' AND (sender_kind IS NULL OR sender_kind='human') AND bridge_staging<>${bridgeStage.hidden}
         ORDER BY row_id DESC LIMIT 1`
      ),
      recentHuman: db.prepare(
        `SELECT created_at FROM messages
         WHERE chat_id=? AND created_at >= ? AND role='user'
           AND COALESCE(sender_kind, 'human')='human' AND bridge_staging<>${bridgeStage.hidden}`
      ),
      questions: db.prepare(
        `SELECT chat_id, row_id, created_at FROM messages
         WHERE needs_answer=1 AND bridge_staging<>${bridgeStage.hidden}`
      ),
      userChatsByUser: db.prepare(
        'SELECT chat_id, seen_at, click_score, click_at FROM user_chats WHERE user_id=?'
      ),
      userChatSingle: db.prepare(
        'SELECT seen_at, click_score, click_at FROM user_chats WHERE user_id=? AND chat_id=?'
      )
    }
    sortMetricStmtsCache.set(db, stmts)
  }
  return stmts
}

export function allBaseChatSortMetrics(db: Db, chatIds: readonly string[], now = Date.now()): Map<string, BaseChatSortMetrics> {
  const result = new Map<string, BaseChatSortMetrics>()
  if (chatIds.length === 0) return result

  const stmts = getSortMetricStmts(db)
  const lastHumanRowId = new Map<string, number>()

  for (const chatId of chatIds) {
    const lastUser = stmts.lastUser.get(chatId) as { sender_kind: string | null } | undefined
    const lastTurnByHuman = lastUser !== undefined && (lastUser.sender_kind === null || lastUser.sender_kind === 'human')
    const lastHuman = stmts.lastHuman.get(chatId) as { row_id: number; created_at: number } | undefined
    if (lastHuman) lastHumanRowId.set(chatId, Number(lastHuman.row_id))
    result.set(chatId, {
      oldestQuestionAt: null,
      lastTurnByHuman,
      lastHumanAt: lastHuman ? Number(lastHuman.created_at) : null,
      baseHumanScore: 0
    })
  }

  const cutoff14d = now - SESSION_WINDOW_MS
  const cutoff7d = now - HABIT_WINDOW_MS
  for (const chatId of chatIds) {
    const entry = result.get(chatId)
    if (!entry || entry.lastHumanAt === null) continue

    const recencyAgeHours = Math.max(0, (now - entry.lastHumanAt) / HOUR_MS)
    let score = RECENCY_BOOST_WEIGHT * Math.pow(2, -recencyAgeHours / RECENCY_HALF_LIFE_HOURS)

    if (entry.lastHumanAt >= cutoff14d) {
      const rows = stmts.recentHuman.all(chatId, cutoff14d) as { created_at: number }[]
      const buckets = new Map<number, { count: number; maxCreatedAt: number }>()
      const days7d = new Set<number>()

      for (const row of rows) {
        const createdAt = Number(row.created_at)
        const bucketKey = Math.floor(createdAt / HOUR_MS)
        const bucket = buckets.get(bucketKey)
        if (bucket) {
          bucket.count += 1
          if (createdAt > bucket.maxCreatedAt) bucket.maxCreatedAt = createdAt
        } else {
          buckets.set(bucketKey, { count: 1, maxCreatedAt: createdAt })
        }
        if (createdAt >= cutoff7d) {
          days7d.add(Math.floor((createdAt + UTC_PLUS_3_MS) / DAY_MS))
        }
      }

      for (const bucket of buckets.values()) {
        const ageDays = Math.max(0, (now - bucket.maxCreatedAt) / DAY_MS)
        score += (1 + 0.25 * Math.log(bucket.count)) * Math.pow(2, -ageDays / SESSION_HALF_LIFE_DAYS)
      }

      score += HABIT_DAY_WEIGHT * days7d.size
    }

    entry.baseHumanScore = score
  }

  const questionRows = stmts.questions.all() as { chat_id: string; row_id: number; created_at: number }[]
  for (const row of questionRows) {
    const entry = result.get(row.chat_id)
    if (!entry) continue
    const minRowId = lastHumanRowId.get(row.chat_id) ?? 0
    if (Number(row.row_id) <= minRowId) continue
    const createdAt = Number(row.created_at)
    if (entry.oldestQuestionAt === null || createdAt < entry.oldestQuestionAt) {
      entry.oldestQuestionAt = createdAt
    }
  }

  return result
}

export function applyUserChatSortBoost(
  db: Db,
  baseMetrics: ReadonlyMap<string, BaseChatSortMetrics>,
  userId: string,
  now = Date.now()
): Map<string, ChatSortMetrics> {
  const result = new Map<string, ChatSortMetrics>()
  if (baseMetrics.size === 0) return result

  const stmts = getSortMetricStmts(db)
  const userRows = stmts.userChatsByUser.all(userId) as {
    chat_id: string
    seen_at: number
    click_score: number
    click_at: number
  }[]
  const byChat = new Map<string, { seen_at: number; click_score: number; click_at: number }>()
  for (const row of userRows) byChat.set(row.chat_id, row)

  for (const [chatId, base] of baseMetrics) {
    const uc = byChat.get(chatId)
    const boost = uc ? userChatBoost(Number(uc.seen_at), Number(uc.click_score), Number(uc.click_at), now) : 0
    result.set(chatId, {
      oldestQuestionAt: base.oldestQuestionAt,
      lastTurnByHuman: base.lastTurnByHuman,
      lastHumanAt: base.lastHumanAt,
      humanScore: roundHumanScore(base.baseHumanScore + boost)
    })
  }
  return result
}

export function applySingleUserChatSortBoost(
  db: Db,
  chatId: string,
  base: BaseChatSortMetrics,
  userId: string,
  now = Date.now()
): ChatSortMetrics {
  const stmts = getSortMetricStmts(db)
  const uc = stmts.userChatSingle.get(userId, chatId) as {
    seen_at: number
    click_score: number
    click_at: number
  } | undefined
  const boost = uc ? userChatBoost(Number(uc.seen_at), Number(uc.click_score), Number(uc.click_at), now) : 0
  return {
    oldestQuestionAt: base.oldestQuestionAt,
    lastTurnByHuman: base.lastTurnByHuman,
    lastHumanAt: base.lastHumanAt,
    humanScore: roundHumanScore(base.baseHumanScore + boost)
  }
}

export function allChatSortMetrics(
  db: Db,
  chatIds: readonly string[],
  now = Date.now(),
  userId?: string
): Map<string, ChatSortMetrics> {
  const base = allBaseChatSortMetrics(db, chatIds, now)
  if (userId !== undefined) return applyUserChatSortBoost(db, base, userId, now)
  const result = new Map<string, ChatSortMetrics>()
  for (const [chatId, entry] of base) {
    result.set(chatId, {
      oldestQuestionAt: entry.oldestQuestionAt,
      lastTurnByHuman: entry.lastTurnByHuman,
      lastHumanAt: entry.lastHumanAt,
      humanScore: roundHumanScore(entry.baseHumanScore)
    })
  }
  return result
}

export function chatSortMetrics(db: Db, chatId: string, now = Date.now(), userId?: string): ChatSortMetrics {
  return allChatSortMetrics(db, [chatId], now, userId).get(chatId) ?? {
    oldestQuestionAt: null,
    lastTurnByHuman: false,
    lastHumanAt: null,
    humanScore: 0
  }
}

export function jumpMessage(db: Db, chatId: string, mode: JumpMode, direction: 'up' | 'down', from?: string, before?: number, user?: string) {
  const anchor = from !== undefined
    ? db.prepare(`SELECT created_at,row_id FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND id=?`).get(chatId, from)
    : before !== undefined && db.prepare(`SELECT created_at,row_id FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND row_id=?`).get(chatId, before)
  if ((from !== undefined || before !== undefined) && !anchor) throw new HttpError(404, 'Message not found')
  const order = direction === 'up' ? 'DESC' : 'ASC'
  const comparison = direction === 'up' ? '<' : '>'
  const filter = mode === 'questions' ? 'needs_answer=1' : "role='user' AND (sender_kind='human' OR sender_kind IS NULL) AND (author=? OR author IS NULL)"
  const rows = db.prepare(`SELECT id, sender_kind, CASE WHEN sender_kind IS NULL THEN text END AS text
    FROM messages WHERE chat_id=? AND bridge_staging<>${bridgeStage.hidden} AND ${filter} ${anchor ? `AND (created_at,row_id)${comparison}(?,?)` : ''}
    ORDER BY created_at ${order},row_id ${order} ${mode === 'questions' ? 'LIMIT 1' : ''}`)
    .iterate(chatId, ...(mode === 'mine' ? [user ?? null] : []), ...(anchor ? [anchor.created_at, anchor.row_id] : []))
  for (const row of rows) {
    if (mode === 'questions' || row.sender_kind === 'human' || classifySender('user', String(row.text)).senderKind === 'human') {
      return { messageId: String(row.id) }
    }
  }
  return { messageId: null }
}
