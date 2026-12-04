import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { transaction, type Db } from './db.js'
import { HttpError } from '../core/errors.js'

export const maxImageBytes = 10 * 1024 * 1024
const idPattern = /^[a-f0-9]{64}\.(png|jpe?g|gif|webp)$/
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
function identify(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(png)) return ['png', 'image/png']
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['jpg', 'image/jpeg']
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return ['gif', 'image/gif']
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return ['webp', 'image/webp']
  }
  throw new HttpError(415, 'Supported images: PNG, JPEG, GIF, WebP')
}

export class Attachments {
  constructor(private readonly db: Db, private readonly dataDir: string) {}
  async put(user: string, bytes: Buffer) {
    if (bytes.length > maxImageBytes) throw new HttpError(413, 'Image exceeds 10 MiB')
    const [ext, mime] = identify(bytes)
    const sha = createHash('sha256').update(bytes).digest('hex')
    const id = `${sha}.${ext}`
    const directory = join(this.dataDir, 'attachments')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = join(directory, `.${randomUUID()}.tmp`)
    try {
      const file = await open(temporary, 'wx', 0o600)
      try {
        await file.writeFile(bytes)
        await file.sync()
      } finally { await file.close() }
      await rename(temporary, this.path(id))
      const directoryHandle = await open(directory, 'r')
      try { await directoryHandle.sync() } finally { await directoryHandle.close() }
    } finally { await rm(temporary, { force: true }) }
    transaction(this.db, () => {
      this.db.prepare('INSERT OR IGNORE INTO attachments VALUES (?, ?, ?, ?, ?)').run(id, sha, ext, mime, bytes.length)
      this.db.prepare('INSERT OR IGNORE INTO attachment_owners VALUES (?, ?)').run(id, user)
    })
    return { id, mime, size: bytes.length }
  }
  owns(user: string, id: string) {
    return idPattern.test(id) && Boolean(this.db.prepare(
      'SELECT 1 FROM attachment_owners WHERE owner=? AND id=?'
    ).get(user, id))
  }
  path(id: string) {
    if (!idPattern.test(id)) throw new HttpError(404, 'Attachment not found')
    return join(this.dataDir, 'attachments', id)
  }
  async get(user: string, id: string, canRead: (chat: { id: string; owner: string }) => boolean) {
    const path = this.path(id)
    const file = this.db.prepare('SELECT mime, size FROM attachments WHERE id=?').get(id)
    const chats = this.db.prepare(`
      SELECT DISTINCT c.id,c.owner FROM message_attachments a
      JOIN messages m ON m.id=a.message_id JOIN chats c ON c.id=m.chat_id WHERE a.id=?
    `).all(id) as { id: string; owner: string }[]
    if (!file || (!this.owns(user, id) && !chats.some(canRead))) throw new HttpError(404, 'Attachment not found')
    const handle = await open(path, 'r').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Attachment not found')
      throw error
    })
    return { stream: handle.createReadStream(), mime: String(file.mime), size: Number(file.size) }
  }
}
