import { createHash, randomUUID } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { ImportSource } from '../core/config.js'
import type { Hub } from '../core/hub.js'
import { transaction, type Db } from '../storage/db.js'
import { chatById, createChat } from '../storage/history.js'
import { maxImageBytes, type Attachments } from '../storage/attachments.js'

const blockSize = 64 * 1024
const maxLine = 2 * 1024 * 1024
type Imported = { role: 'user' | 'assistant'; text: string; key?: string; timestamp?: number; attachments: string[] }

function normalize(raw: unknown, format: ImportSource['format']): Imported | undefined {
  if (!raw || typeof raw !== 'object') return
  const frame = raw as Record<string, unknown>
  const payload = (frame.message ?? frame.payload ?? frame.step_update ?? frame.result ?? frame) as Record<string, unknown>
  let role = payload.role ?? frame.role
  let content = payload.content ?? payload.text ?? frame.text
  let native = payload.id ?? frame.uuid ?? frame.id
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
  if (typeof content !== 'string') content = ''
  if (!(content as string).trim() && !attachments.length) return
  const time = frame.timestamp ?? frame.createdAt
  const at = typeof time === 'string' ? Date.parse(time) : typeof time === 'number' ? time : NaN
  return { role, text: content as string, key: typeof native === 'string' ? native : undefined,
    timestamp: Number.isSafeInteger(at) && Math.abs(at) <= 8.64e15 ? at : undefined, attachments }
}

export async function importJsonl(db: Db, source: ImportSource, hub?: Hub, files?: Attachments) {
  const descriptor = await open(source.file, 'r')
  try {
    const info = await descriptor.stat()
    if (!info.isFile()) throw new Error('Legacy source must be a regular file')
    const inode = `${info.dev}:${info.ino}`
    const fingerprint = async (position: number) => {
      const probe = Buffer.alloc(Math.min(256, position))
      const read = await descriptor.read(probe, 0, probe.length, position - probe.length)
      return createHash('sha256').update(probe.subarray(0, read.bytesRead)).digest('hex')
    }
    if (chatById(db, source.chatId)?.deleted_at != null) return { inserted: 0, skipped: 0 }
    const saved = db.prepare('SELECT * FROM import_cursors WHERE source_id=?').get(source.id)
    let offset = saved?.inode === inode && Number(saved.offset) <= info.size ? Number(saved.offset) : 0
    if (offset && await fingerprint(offset) !== saved?.fingerprint) offset = 0
    const segment = transaction(db, () => {
      const now = Date.now()
      const chat = chatById(db, source.chatId)
      if (chat && chat.owner !== source.owner) throw new Error('Legacy manifest disagrees with chat owner')
      if (!chat) createChat(db, { id: source.chatId, title: source.title, owner: source.owner, profileId: source.profileId })
      const addAlias = db.prepare('INSERT OR IGNORE INTO chat_aliases VALUES (?,?)')
      for (const alias of [...source.aliases, ...(source.nativeId ? [source.nativeId] : [])]) addAlias.run(alias, source.chatId)
      const current = db.prepare('SELECT id,chat_id,source_prefs FROM session_segments WHERE source_id=?').get(source.id)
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
      if (current) return Number(current.id)
      const result = db.prepare(`INSERT INTO session_segments
        (chat_id,profile_id,native_id,source_id,created_at,writable,driver,model,selected_model,source_resume,source_prefs)
        VALUES (?,?,?,?,?,0,?,?,?,?,?)`).run(source.chatId, source.profileId, source.nativeId ?? null, source.id, now,
          source.resumeDriver ?? (source.format === 'normalized' ? 'agy' : source.format),
          source.model ?? null, source.model ?? null, Number(Boolean(source.resumeDriver)), prefs)
      hub?.append(source.chatId, 'history', {})
      return Number(result.lastInsertRowid)
    })
    const resumed = () => source.resumeDriver && db.prepare(`SELECT 1 FROM session_segments
      WHERE chat_id=? AND source_id IS NULL AND native_id=? AND driver=? LIMIT 1`)
      .get(source.chatId, source.nativeId!, source.resumeDriver)
    if (resumed()) return { inserted: 0, skipped: 0, offset }
    let inserted = 0
    let skipped = 0
    let readAt = offset
    let pending = Buffer.alloc(0)
    let tooLong = false
    const root = source.attachmentRoot && await realpath(source.attachmentRoot)
    const scratch = Buffer.alloc(blockSize)
    while (readAt < info.size) {
      const { bytesRead } = await descriptor.read(scratch, 0, Math.min(blockSize, info.size - readAt), readAt)
      if (!bytesRead) break
      const chunk = scratch.subarray(0, bytesRead)
      const records: { value: Imported; key: string; ids: string[] }[] = []
      let last = 0
      for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, last)) {
        const part = chunk.subarray(last, newline)
        const start = offset
        offset = readAt + newline + 1
        last = newline + 1
        const line = !tooLong && pending.length + part.length <= maxLine ? Buffer.concat([pending, part]) : null
        pending = Buffer.alloc(0)
        tooLong = false
        let value: Imported | undefined
        try { if (line) value = normalize(JSON.parse(line.toString('utf8')), source.format) } catch { /* malformed row */ }
        if (!value) {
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
        records.push({ value, key, ids: [...new Set(ids)] })
      }
      const remainder = chunk.subarray(last)
      if (!tooLong && pending.length + remainder.length <= maxLine) pending = Buffer.concat([pending, remainder])
      else { pending = Buffer.alloc(0); tooLong = true }
      readAt += bytesRead
      const mark = await fingerprint(offset)
      if (resumed()) break
      transaction(db, () => {
        for (const { value, key, ids } of records) {
          const id = randomUUID()
          const body = value.text || '[Изображение]'
          const row = db.prepare(`INSERT INTO messages(id,chat_id,segment_id,role,text,source_key,created_at)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(chat_id,source_key) DO NOTHING`)
            .run(id, source.chatId, segment, value.role, body, key, value.timestamp ?? Math.trunc(info.mtimeMs))
          if (!row.changes) continue
          ids.forEach((attachment, index) => db.prepare('INSERT INTO message_attachments VALUES (?,?,?)').run(id, attachment, index))
          inserted++
        }
        db.prepare(`INSERT INTO import_cursors VALUES (?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET
          inode=excluded.inode,offset=excluded.offset,fingerprint=excluded.fingerprint`).run(source.id, inode, offset, mark)
        if (records.length) hub?.append(source.chatId, 'history', {})
      })
      hub?.notify()
      await setImmediate()
    }
    hub?.notify()
    return { inserted, skipped, offset }
  } finally { await descriptor.close() }
}
