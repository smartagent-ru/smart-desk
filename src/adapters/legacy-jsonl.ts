import { classifySender, visibleMessageText } from '../storage/senders.js'
import { createHash, randomUUID } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { ImportSource, Profile } from '../core/config.js'
import type { Hub } from '../core/hub.js'
import { transaction, type Db } from '../storage/db.js'
import { chatById, contextLimit, createChat, markImportedArchiveRead, messageById, storeChatUsage, updateChatFromHistory } from '../storage/history.js'
import { maxImageBytes, type Attachments } from '../storage/attachments.js'

const blockSize = 64 * 1024
const maxLine = 2 * 1024 * 1024
type Imported = { role: 'user' | 'assistant'; text: string; key?: string; attachments: string[] }
type ImportOptions = { profile?: Profile; readers?: string[] }

function cleanClaudeText(text: string) {
  const serviceBlocks = /<(system-reminder|task-notification|local-command-caveat|local-command-stdout|tools-used-before-summary)>[\s\S]*?<\/\1>/g
  const commands = /(?:<(command-name|command-message|command-args)>[\s\S]*?<\/\1>\s*)+/g
  const cleaned = text.replace(serviceBlocks, '').replace(commands, block => {
    const name = block.match(/<command-name>([\s\S]*?)<\/command-name>/)?.[1].trim()
      ?? block.match(/<command-message>([\s\S]*?)<\/command-message>/)?.[1].trim()
    if (!name || name === '/compact' || name === 'compact') return ''
    const args = block.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1].trim()
    const trailing = block.match(/\s*$/)![0]
    return [name.startsWith('/') ? name : `/${name}`, args].filter(Boolean).join(' ') + trailing
  })
  return cleaned === text ? text : cleaned.trim()
}

function normalize(frame: Record<string, unknown>, format: ImportSource['format']): Imported | undefined {
  const payload = (frame.message ?? frame.payload ?? frame.step_update ?? frame.result ?? frame) as Record<string, unknown>
  let role = payload.role ?? frame.role
  let content = payload.content ?? payload.text ?? frame.text
  let native = payload.id ?? frame.uuid ?? frame.id
  if (format === 'claude') {
    role = frame.type
  }
  if (format === 'codex' && (frame.type !== 'response_item' || payload.type !== 'message')) return
  if (format === 'agy') {
    if (frame.event === 'step_update' && payload.step_type === 'user_input' && payload.state === 'DONE') {
      role = 'user'
      content = payload.text ?? payload.content
      native = typeof payload.step_index === 'number' ? `step:${payload.step_index}` : native
    } else if (frame.event === 'result' && typeof payload.response === 'string') {
      role = 'assistant'
      content = payload.response
      native = typeof payload.num_turns === 'number' ? `result:${payload.num_turns}` : native
    } else if (frame.event) return
  }
  if (role !== 'user' && role !== 'assistant') return
  if (typeof content !== 'string' && Array.isArray(content)) content = content
    .filter(part => part && ['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string')
    .map(part => part.text).join('\n')
  const files = payload.attachments ?? frame.attachments
  const attachments = Array.isArray(files) ? files.flatMap(file => {
    const path = typeof file === 'string' ? file : file?.path
    return typeof path === 'string' ? [path] : []
  }) : []
  const text = typeof content !== 'string' ? '' : format === 'claude' ? cleanClaudeText(content) : content
  if (format === 'claude' && (text.trim() === 'No response requested.' || text.trim().startsWith('[Request interrupted'))) return
  return { role, text, key: typeof native === 'string' ? native : undefined, attachments }
}

function contextUsage(frame: Record<string, unknown>, source: ImportSource, selectedModel: string | null, profile?: Profile) {
  const message = frame.message as Record<string, unknown> | undefined
  for (const raw of [message?.usage, frame.usage]) {
    if (!raw || typeof raw !== 'object') continue
    const usage = raw as Record<string, unknown>
    const used = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((sum, key) => {
      const count = usage[key]
      return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? sum + count : sum
    }, 0)
    if (!used || !Number.isSafeInteger(used)) continue
    const models = [message?.model, frame.model, source.model, selectedModel].filter(model => typeof model === 'string')
    if (!models.length && profile?.model) models.push(profile.model)
    const [model] = models
    const configured = profile?.models.find(entry => entry.id === model)?.contextTokens
    const driver = source.format === 'normalized' ? profile?.driver : source.format
    const claude = model && /^(claude|sonnet|opus|haiku)/i.test(model)
    const limit = configured ?? (driver === 'agy' && !claude ? 1_000_000 : 200_000)
    return { used, limit: contextLimit(used, limit, ...models) }
  }
}

export async function importJsonl(db: Db, source: ImportSource, hub?: Hub, files?: Attachments,
  { profile, readers = [source.owner] }: ImportOptions = {}) {
  const descriptor = await open(source.file, 'r')
  try {
    const info = await descriptor.stat()
    if (!info.isFile()) throw new Error('Legacy source must be a regular file')
    const inode = `${info.dev}:${info.ino}`
    const claude = source.format === 'claude'
    const fingerprint = async (position: number) => {
      const probe = Buffer.alloc(Math.min(256, position))
      const read = await descriptor.read(probe, 0, probe.length, position - probe.length)
      return createHash('sha256').update(probe.subarray(0, read.bytesRead)).digest('hex')
    }
    if (chatById(db, source.chatId)?.deleted_at != null) return { inserted: 0, skipped: 0 }
    const saved = db.prepare('SELECT * FROM import_cursors WHERE source_id=?').get(source.id)
    let offset = saved?.inode === inode && Number(saved.offset) <= info.size ? Number(saved.offset) : 0
    if (offset && await fingerprint(offset) !== saved?.fingerprint) offset = 0
    const { id: segment, replayOffset } = transaction(db, () => {
      const now = Date.now()
      const chat = chatById(db, source.chatId)
      if (chat && chat.owner !== source.owner) throw new Error('Legacy manifest disagrees with chat owner')
      if (!chat) createChat(db, { id: source.chatId, title: source.title, owner: source.owner, profileId: source.profileId })
      const addAlias = db.prepare('INSERT OR IGNORE INTO chat_aliases VALUES (?,?)')
      for (const alias of [...source.aliases, ...(source.nativeId ? [source.nativeId] : [])]) addAlias.run(alias, source.chatId)
      const current = db.prepare('SELECT id,chat_id,source_prefs,source_replay_offset FROM session_segments WHERE source_id=?').get(source.id)
      if (current && current.chat_id !== source.chatId) throw new Error('Legacy source already belongs to another chat')
      const prefs = source.pinned !== undefined || source.routerLocked !== undefined || source.cwd || source.model ||
        source.folder || source.resumeDriver
        ? JSON.stringify([source.title, source.profileId, source.cwd, source.model, source.pinned, source.routerLocked,
          source.folder, source.resumeDriver, source.nativeId]) : null
      if (prefs && prefs !== current?.source_prefs) {
        if (source.folder) {
          db.prepare('INSERT INTO folders(id,owner,name) VALUES (?,?,?) ON CONFLICT(owner,name) DO NOTHING')
            .run(randomUUID(), source.owner, source.folder)
        }
        db.prepare(`UPDATE chats SET title=?,cwd=coalesce(?,cwd),
          pinned_at=CASE WHEN ? IS NULL THEN pinned_at WHEN ? THEN coalesce(pinned_at,?) ELSE NULL END,
          router_locked=coalesce(?,router_locked),
          folder=coalesce((SELECT id FROM folders WHERE owner=? AND name=?),folder) WHERE id=?`)
          .run(source.title, source.cwd ?? null, source.pinned === undefined ? null : 1, source.pinned ? 1 : 0, now,
            source.routerLocked === undefined ? null : Number(source.routerLocked), source.owner, source.folder ?? null, source.chatId)
        db.prepare(`UPDATE chats SET profile_id=?,selected_model=? WHERE id=? AND NOT EXISTS
          (SELECT 1 FROM session_segments WHERE chat_id=? AND source_id IS NULL)`)
          .run(source.profileId, source.model ?? null, source.chatId, source.chatId)
        hub?.append(source.chatId, 'chat', {})
        if (current) db.prepare(`UPDATE session_segments SET profile_id=?,driver=?,source_resume=?,source_prefs=?,
          model=?,selected_model=?,native_id=? WHERE id=?`)
          .run(source.profileId, source.resumeDriver ?? (source.format === 'normalized' ? 'agy' : source.format),
            Number(Boolean(source.resumeDriver)), prefs, source.model ?? null, source.model ?? null, source.nativeId ?? null, current.id)
      }
      if (current) return { id: Number(current.id), replayOffset: current.source_replay_offset }
      const result = db.prepare(`INSERT INTO session_segments
        (chat_id,profile_id,native_id,source_id,created_at,writable,driver,model,selected_model,source_resume,source_prefs)
        VALUES (?,?,?,?,?,0,?,?,?,?,?)`).run(source.chatId, source.profileId, source.nativeId ?? null, source.id, now,
          source.resumeDriver ?? (source.format === 'normalized' ? 'agy' : source.format),
          source.model ?? null, source.model ?? null, Number(Boolean(source.resumeDriver)), prefs)
      hub?.append(source.chatId, 'history', {})
      return { id: Number(result.lastInsertRowid), replayOffset: null }
    })
    const resumed = () => !source.bridgeSendCommand && source.resumeDriver && db.prepare(`SELECT 1 FROM session_segments
      WHERE chat_id=? AND source_id IS NULL AND native_id=? AND driver=? LIMIT 1`)
      .get(source.chatId, source.nativeId!, source.resumeDriver)
    if (resumed() && replayOffset == null) return { inserted: 0, skipped: 0, offset }
    const size = replayOffset == null ? info.size : Math.min(info.size, Number(replayOffset))
    const hasWritable = () => db.prepare(`SELECT 1 FROM session_segments
      WHERE chat_id=? AND source_id IS NULL AND writable=1 LIMIT 1`).get(source.chatId)
    let initialReadSeq = saved ? saved.initial_read_seq as number | null : hasWritable() ? null : 0
    const liveAppend = saved?.inode === inode && offset === Number(saved.offset) && initialReadSeq === null && replayOffset == null
    let lastTimestamp = offset ? saved?.last_timestamp as number | null : null
    const fallbackTime = Math.trunc(info.mtimeMs)
    let inserted = 0
    let skipped = 0
    let readAt = offset
    let pending = Buffer.alloc(0)
    let tooLong = false
    const root = source.attachmentRoot && await realpath(source.attachmentRoot)
    const scratch = Buffer.alloc(blockSize)
    while (readAt < size) {
      const { bytesRead } = await descriptor.read(scratch, 0, Math.min(blockSize, size - readAt), readAt)
      if (!bytesRead) break
      const chunk = scratch.subarray(0, bytesRead)
      const selectedModel = chatById(db, source.chatId)?.selected_model ?? null
      const records: { value: Imported; key: string; ids: string[]; at: number }[] = []
      let usage: { used: number; limit: number; at: number } | undefined
      let last = 0
      for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, last)) {
        const part = chunk.subarray(last, newline)
        const start = offset
        offset = readAt + newline + 1
        last = newline + 1
        const line = !tooLong && pending.length + part.length <= maxLine ? Buffer.concat([pending, part]) : null
        pending = Buffer.alloc(0)
        tooLong = false
        let frame: Record<string, unknown> | undefined
        try { if (line) frame = JSON.parse(line.toString('utf8')) } catch { /* malformed row */ }
        if (!frame || typeof frame !== 'object' || (claude && (
          (frame.type !== 'user' && frame.type !== 'assistant') ||
          frame.isMeta === true || frame.isSidechain === true || frame.isSynthetic === true))) {
          skipped++
          continue
        }
        const value = normalize(frame, source.format)
        const timestamp = claude ? frame.timestamp : frame.timestamp ?? frame.createdAt
        const parsed = typeof timestamp === 'string' ? Date.parse(timestamp) : timestamp
        const explicit = typeof parsed === 'number' && Number.isSafeInteger(parsed) && Math.abs(parsed) <= 8.64e15
          ? (claude ? Math.floor(parsed / 1000) * 1000 : parsed) : undefined
        if (value && explicit !== undefined) lastTimestamp = explicit
        const at = explicit ?? (claude ? lastTimestamp : null) ?? fallbackTime
        const measured = (!claude || value) && contextUsage(frame, source, selectedModel, profile)
        if (measured) usage = { ...measured, at }
        if (!value || (!visibleMessageText(value.text).trim() && !value.attachments.length)) {
          skipped++
          continue
        }
        const key = value.key ? `native:${source.format}:${source.nativeId ?? source.id}:${value.key}` :
          `row:${source.id}:${start}:${createHash('sha256').update(line!).digest('hex')}`
        const ids: string[] = []
        if (files && root) for (const path of value.attachments) {
          try {
            const file = await realpath(resolve(root, path))
            const inside = relative(root, file)
            if (inside === '..' || inside.startsWith('../') || isAbsolute(inside)) continue
            const handle = await open(file, 'r')
            try {
              const stat = await handle.stat()
              if (!stat.isFile() || stat.size > maxImageBytes) continue
              const bytes = Buffer.alloc(stat.size)
              const read = await handle.read(bytes, 0, bytes.length, 0)
              ids.push((await files.put(source.owner, bytes.subarray(0, read.bytesRead))).id)
            } finally { await handle.close() }
          } catch { /* retain the accompanying message when old media is unavailable */ }
        }
        records.push({ value, key, ids: [...new Set(ids)], at })
      }
      const remainder = chunk.subarray(last)
      if (!tooLong && pending.length + remainder.length <= maxLine) pending = Buffer.concat([pending, remainder])
      else { pending = Buffer.alloc(0); tooLong = true }
      readAt += bytesRead
      const mark = await fingerprint(offset)
      if (resumed() && replayOffset == null) break
      transaction(db, () => {
        const bridgeCommand = source.bridgeSendCommand
        const fallback = bridgeCommand?.every(arg => !arg.includes('{message_id}'))
        const matchBridge = bridgeCommand && db.prepare(`SELECT m.id, q.position, q.status FROM queue_items q
          JOIN messages m ON m.id=q.message_id
          WHERE q.chat_id=? AND q.bridge_source=? AND q.status IN ('delivered','uncertain','dispatching') AND m.bridge_staging<>0
          AND (m.id=? OR (?=1 AND trim(m.text)=? AND q.started_at<=?)) ORDER BY m.id=? DESC,q.position LIMIT 1`)
        let lastInserted = 0
        for (const { value, key, ids, at } of records) {
          const id = randomUUID()
          const body = visibleMessageText(value.text) || '[Изображение]'
          if (value.role === 'user' && matchBridge) {
            const explicitId = value.key ?? ''
            const cleanBody = body.replace(/\s*\n+Код письма:\s*[0-9a-f-]+\s*$/i, '').trim()
            const staged = matchBridge.get(source.chatId, source.id, explicitId, Number(fallback), cleanBody,
              at + 5000, explicitId)
            if (staged && !db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND source_key=?').get(source.chatId, key)) {
              const row = db.prepare(`UPDATE messages SET bridge_staging=0,segment_id=?,source_key=?,created_at=?,text=?
                WHERE id=? RETURNING row_id`).get(segment, key, at, cleanBody || body, staged.id)
              if (staged.status !== 'delivered') {
                db.prepare(`UPDATE queue_items SET status='delivered',outcome='completed',finished_at=coalesce(finished_at,?)
                  WHERE position=?`).run(at, staged.position)
              }
              ids.forEach((attachment, index) => db.prepare('INSERT OR IGNORE INTO message_attachments VALUES (?,?,?)')
                .run(staged.id, attachment, index))
              inserted++
              lastInserted = Math.max(lastInserted, Number(row?.row_id))
              continue
            }
          }
          const sender = classifySender(value.role, value.text)
          const row = db.prepare(`INSERT INTO messages(id,chat_id,segment_id,role,text,source_key,created_at,sender_kind,sender_label,sender_source)
            VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chat_id,source_key) DO NOTHING`)
            .run(id, source.chatId, segment, value.role, body, key, at,
              sender.senderKind, sender.senderLabel ?? null, sender.senderSource ?? null)
          if (!row.changes) continue
          ids.forEach((attachment, index) => db.prepare('INSERT INTO message_attachments VALUES (?,?,?)').run(id, attachment, index))
          if (liveAppend && value.role === 'assistant') hub?.append(source.chatId, 'message', messageById(db, id))
          inserted++
          lastInserted = Math.max(lastInserted, Number(row.lastInsertRowid))
        }
        const writable = hasWritable()
        if (lastInserted) {
          updateChatFromHistory(db, source.chatId)
          if (initialReadSeq !== null && !writable) {
            for (const user of readers) markImportedArchiveRead(db, user, source.chatId, initialReadSeq, lastInserted)
            initialReadSeq = lastInserted
          }
        }
        if (usage && (!writable || Number(db.prepare('SELECT updated_at FROM chat_usage WHERE chat_id=?')
          .get(source.chatId)?.updated_at ?? -Infinity) <= usage.at)) {
          storeChatUsage(db, source.chatId, usage.used, usage.limit, usage.at)
          hub?.append(source.chatId, 'chat', {})
        }
        if (writable || readAt >= size) initialReadSeq = null
        db.prepare(`INSERT INTO import_cursors(source_id,inode,offset,fingerprint,last_timestamp,initial_read_seq)
          VALUES (?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET inode=excluded.inode,offset=excluded.offset,
          fingerprint=excluded.fingerprint,last_timestamp=excluded.last_timestamp,initial_read_seq=excluded.initial_read_seq`)
          .run(source.id, inode, offset, mark, lastTimestamp, initialReadSeq)
        if (replayOffset != null && readAt >= size) {
          db.prepare('UPDATE session_segments SET source_replay_offset=NULL WHERE id=?').run(segment)
        }
        if (lastInserted) {
          hub?.append(source.chatId, 'history', {})
          if (!usage) hub?.append(source.chatId, 'chat', {})
        }
      })
      hub?.notify()
      await setImmediate()
    }
    if (!saved && !size) {
      db.prepare(`INSERT INTO import_cursors(source_id,inode,offset,fingerprint) VALUES (?,?,0,?)`)
        .run(source.id, inode, createHash('sha256').digest('hex'))
    }
    hub?.notify()
    return { inserted, skipped, offset }
  } finally { await descriptor.close() }
}
