import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { HttpError } from '../core/errors.js'
import type { AllowedChats, NewUser, UserAccount, UserPatch, UserProfile } from '../shared/protocol.js'
import { transaction, type Db } from './db.js'

export const sessionSeconds = 30 * 24 * 60 * 60
export const usernamePattern = /^[\p{L}\p{N}_.@-]{1,128}$/u
const columns = 'id,username,display_name AS displayName,role,allowed_chats AS allowedChats,created_at AS createdAt,disabled_at AS disabledAt'
type Row = Omit<UserAccount, 'allowedChats'> & { allowedChats: string }
const encodeChats = (chats: AllowedChats) => chats === 'all' ? chats : JSON.stringify(chats)
const decode = (row: Row): UserAccount => ({
  ...row, allowedChats: row.allowedChats === 'all' ? 'all' : JSON.parse(row.allowedChats) as string[]
})
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

function hashPassword(password: string) {
  const salt = randomBytes(16)
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`
}

function checkPassword(password: string, stored?: string) {
  const match = stored?.match(/^scrypt\$([a-f0-9]{32})\$([a-f0-9]{128})$/)
  const salt = match ? Buffer.from(match[1], 'hex') : Buffer.alloc(16)
  const expected = match ? Buffer.from(match[2], 'hex') : Buffer.alloc(64)
  return timingSafeEqual(scryptSync(password, salt, 64), expected) && Boolean(match)
}

export function userRoleProfile({ id, username, displayName, role }: UserAccount, viaProxy: boolean): UserProfile {
  return { id, username, displayName, role, canWrite: role !== 'viewer', isAdmin: role === 'admin', viaProxy }
}

export function userById(db: Db, id: string) {
  const row = db.prepare(`SELECT ${columns} FROM users WHERE id=?`).get(id) as Row | undefined
  return row && decode(row)
}

export class Users {
  constructor(private readonly db: Db) {}

  get(id: string) { return userById(this.db, id) }

  list() {
    return (this.db.prepare(`SELECT ${columns} FROM users ORDER BY username`).all() as Row[]).map(decode)
  }

  create({ username, displayName, password, role, allowedChats }: NewUser) {
    const row = this.db.prepare(`INSERT INTO users(id,username,display_name,password_hash,role,allowed_chats,created_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(username) DO NOTHING RETURNING ${columns}`)
      .get(randomUUID(), username, displayName, hashPassword(password), role, encodeChats(allowedChats), Date.now()) as Row | undefined
    if (!row) throw new HttpError(409, 'Username already exists')
    return decode(row)
  }

  private legacyAccount(username: string, displayName: string, passwordHash: string) {
    // Existing chats and preferences already use the proxy/local login as their owner key.
    this.db.prepare(`INSERT OR IGNORE INTO users(id,username,display_name,password_hash,role,created_at)
      VALUES (?,?,?,?,'admin',?)`).run(username, username, displayName, passwordHash, Date.now())
    const row = this.db.prepare(`SELECT ${columns} FROM users WHERE username=?`).get(username) as Row | undefined
    return row && decode(row)
  }

  proxy(username: string) {
    const row = this.db.prepare(`SELECT ${columns} FROM users WHERE username=?`).get(username) as Row | undefined
    return row ? decode(row) : this.legacyAccount(username, username, '')
  }

  bootstrap(username: string, displayName: string, password: string) {
    transaction(this.db, () => {
      if (!this.db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
        this.legacyAccount(username, displayName, hashPassword(password))
      }
    })
  }

  login(username: string, password: string) {
    const row = this.db.prepare(`SELECT ${columns},password_hash FROM users WHERE username=?`)
      .get(username) as (Row & { password_hash: string }) | undefined
    if (!checkPassword(password, row?.password_hash) || !row || row.disabledAt !== null) {
      throw new HttpError(401, 'Invalid username or password')
    }
    const { password_hash: _passwordHash, ...account } = row
    const token = randomBytes(32).toString('hex')
    const now = Date.now()
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM user_sessions WHERE expires_at<=?').run(now)
      this.db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?)')
        .run(tokenHash(token), account.id, now, now + sessionSeconds * 1000)
    })
    return { token, user: decode(account) }
  }

  session(token: string | undefined) {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return
    const row = this.db.prepare(`SELECT ${columns} FROM users WHERE disabled_at IS NULL AND id=(
      SELECT user_id FROM user_sessions WHERE token_hash=? AND expires_at>?)`)
      .get(tokenHash(token), Date.now()) as Row | undefined
    return row && decode(row)
  }

  logout(token: string | undefined) {
    if (token) this.db.prepare('DELETE FROM user_sessions WHERE token_hash=?').run(tokenHash(token))
  }

  private existing(id: string) {
    const current = userById(this.db, id)
    if (!current) throw new HttpError(404, 'User not found')
    return current
  }

  private keepAdmin(current: UserAccount) {
    if (current.role === 'admin' && current.disabledAt === null &&
      !this.db.prepare("SELECT 1 FROM users WHERE role='admin' AND disabled_at IS NULL AND id<>?").get(current.id)) {
      throw new HttpError(409, 'At least one active administrator is required')
    }
  }

  update(id: string, patch: UserPatch) {
    const passwordHash = patch.password === undefined ? null : hashPassword(patch.password)
    return transaction(this.db, () => {
      const current = this.existing(id)
      const disabledAt = patch.disabled === undefined ? current.disabledAt
        : patch.disabled ? current.disabledAt ?? Date.now() : null
      const row = this.db.prepare(`UPDATE users SET display_name=?,role=?,allowed_chats=?,disabled_at=?,
        password_hash=coalesce(?,password_hash) WHERE id=? RETURNING ${columns}`)
        .get(patch.displayName ?? current.displayName, patch.role ?? current.role,
          encodeChats(patch.allowedChats ?? current.allowedChats), disabledAt, passwordHash, id) as Row
      if (disabledAt !== null || passwordHash !== null) this.db.prepare('DELETE FROM user_sessions WHERE user_id=?').run(id)
      return decode(row)
    })
  }

  delete(id: string) {
    transaction(this.db, () => {
      this.keepAdmin(this.existing(id))
      this.db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE owner=? AND status='pending'").run(id)
      this.db.prepare('DELETE FROM users WHERE id=?').run(id)
    })
  }
}
