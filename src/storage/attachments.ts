import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { transaction, type Db } from './db.js'
import { HttpError } from '../core/errors.js'

export const maxImageBytes = 25 * 1024 * 1024
export const maxAttachmentBytes = 100 * 1024 * 1024
const imageExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])
const mimeTypes = new Map([
  ['txt', 'text/plain'], ['md', 'text/markdown'], ['log', 'text/plain'],
  ['json', 'application/json'], ['csv', 'text/csv'], ['pdf', 'application/pdf'],
  ['yaml', 'application/yaml'], ['yml', 'application/yaml'], ['xml', 'application/xml'],
  ['sig', 'application/pgp-signature'], ['zip', 'application/zip'], ['gz', 'application/gzip'],
  ['tar', 'application/x-tar'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['doc', 'application/msword'], ['xls', 'application/vnd.ms-excel'], ['rtf', 'application/rtf'],
  ['pem', 'application/x-pem-file'], ['crt', 'application/x-x509-ca-cert'], ['key', 'application/octet-stream'],
  ['ovpn', 'application/x-openvpn-profile'], ['conf', 'text/plain'], ['ini', 'text/plain'],
  ['toml', 'application/toml'], ['py', 'text/x-python'], ['js', 'text/javascript'],
  ['ts', 'text/typescript'], ['sh', 'application/x-sh'], ['sql', 'application/sql'],
  ['html', 'text/html'], ['css', 'text/css'], ['svg', 'image/svg+xml'],
  ['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['ogg', 'audio/ogg'],
  ['mp4', 'video/mp4'], ['webm', 'video/webm']
])
const safeExtension = /^[a-z0-9]{1,16}$/
const idPattern = /^[a-f0-9]{64}\.[a-z0-9]{1,16}$/
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
function identifyImage(bytes: Buffer): [string, string] | null {
  if (bytes.subarray(0, 8).equals(png)) return ['png', 'image/png']
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['jpg', 'image/jpeg']
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return ['gif', 'image/gif']
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return ['webp', 'image/webp']
  }
  return null
}

export class Attachments {
  constructor(private readonly db: Db, private readonly dataDir: string) {}
  async put(user: string, bytes: Buffer, filename?: string) {
    if (bytes.length > maxAttachmentBytes) throw new HttpError(413, 'Attachment exceeds 100 MiB')
    const name = filename?.split(/[\\/]/).at(-1)?.normalize()
    if (name && (name.length > 255 || /[\p{Cc}\p{Cf}]/u.test(name))) {
      throw new HttpError(400, 'Invalid attachment name')
    }
    const rawExt = name ? extname(name).slice(1).toLowerCase() : ''
    const image = (!name || imageExtensions.has(rawExt)) ? identifyImage(bytes) : null
    if (!name && !image) throw new HttpError(415, 'Supported images: PNG, JPEG, GIF, WebP')
    if (image && bytes.length > maxImageBytes) throw new HttpError(413, 'Image exceeds 25 MiB')
    const ext = image ? image[0] : (safeExtension.test(rawExt) && !imageExtensions.has(rawExt) ? rawExt : 'bin')
    const mime = image ? image[1] : (mimeTypes.get(ext) ?? 'application/octet-stream')
    const storedName = image ? null : name!
    const sha = createHash('sha256').update(bytes).digest('hex')
    const key = storedName !== null ? createHash('sha256').update(JSON.stringify([sha, storedName])).digest('hex') : sha
    const id = `${key}.${ext}`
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
      this.db.prepare('INSERT OR IGNORE INTO attachments(id,sha256,ext,mime,size,name) VALUES (?,?,?,?,?,?)')
        .run(id, sha, ext, mime, bytes.length, storedName)
      this.db.prepare('INSERT OR IGNORE INTO attachment_owners VALUES (?, ?)').run(id, user)
    })
    return { id, mime, size: bytes.length, name: storedName }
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
    const file = this.info(user, id, canRead)
    const handle = await open(this.path(id), 'r').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Attachment not found')
      throw error
    })
    return { ...file, stream: handle.createReadStream() }
  }
  info(user: string, id: string, canRead: (chat: { id: string; owner: string }) => boolean) {
    const file = idPattern.test(id) && this.db.prepare('SELECT mime,size,name FROM attachments WHERE id=?').get(id)
    const chats = this.db.prepare(`
      SELECT DISTINCT c.id,c.owner FROM message_attachments a
      JOIN messages m ON m.id=a.message_id JOIN chats c ON c.id=m.chat_id WHERE a.id=? AND c.deleted_at IS NULL
    `).all(id) as { id: string; owner: string }[]
    if (!file || (!this.owns(user, id) && !chats.some(canRead))) throw new HttpError(404, 'Attachment not found')
    return { id, mime: String(file.mime), size: Number(file.size), name: file.name === null ? null : String(file.name) }
  }
}
