import { execFile } from 'node:child_process'
import { open } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { Config, Profile, QuotaSource } from './config.js'
import type { Driver } from '../drivers/types.js'
import { cliEnv } from '../drivers/transport.js'
import type { Account } from '../shared/protocol.js'

const exec = promisify(execFile)
const maxBytes = 256 * 1024
const refreshMs = 60_000

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function snapshot(value: unknown, fallbackTime: number): Account | undefined {
  const data = record(value)
  const updatedAt = data.updatedAt === undefined ? fallbackTime
    : typeof data.updatedAt === 'string' ? Date.parse(data.updatedAt) : Number(data.updatedAt)
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || updatedAt > 8.64e15) return
  const quota = ([['fiveHour', 300], ['weekly', 10_080]] as const).flatMap(([key, windowMinutes]) => {
    const percent = data[key]
    return typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100
      ? [{ usedPercent: percent, windowMinutes }] : []
  })
  if (!quota.length) return
  return { type: typeof data.type === 'string' ? data.type : 'Снимок',
    plan: typeof data.plan === 'string' ? data.plan : undefined, updatedAt, quotaAt: updatedAt, quota }
}

async function sourceData(source: QuotaSource, profile?: Profile) {
  if (source.file) {
    const handle = await open(source.file, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid quota snapshot file')
      const buffer = Buffer.alloc(maxBytes + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset > maxBytes) throw new Error('Invalid quota snapshot size')
      return { values: JSON.parse(buffer.toString('utf8', 0, offset)), at: Math.trunc(info.mtimeMs) }
    } finally { await handle.close() }
  }
  const [command, ...args] = source.command!
  const { stdout } = await exec(command, args, { cwd: source.cwd, env: profile && cliEnv(profile),
    timeout: 5000, maxBuffer: maxBytes })
  return { values: JSON.parse(stdout), at: Date.now() }
}

export class Quotas {
  private readonly snapshots = new Map<number, Map<string, Account>>()
  private readonly native = new Map<string, Account>()
  private readonly next = new Map<string, number>()
  private readonly work = new Set<Promise<void>>()

  constructor(private readonly config: Config, private readonly codex: Driver) {}

  private poll(key: string, fetch: () => Promise<void>) {
    if ((this.next.get(key) ?? 0) > Date.now()) return
    this.next.set(key, Infinity)
    const task = fetch().catch(() => {
      // Keep the last successful snapshot and its original timestamp.
    }).finally(() => {
      this.next.set(key, Date.now() + refreshMs)
      this.work.delete(task)
    })
    this.work.add(task)
  }

  refresh(profiles: Profile[]) {
    const visible = new Set(profiles.map(profile => profile.id))
    for (const [index, source] of this.config.quotaSources.entries()) {
      if (source.profileId && !visible.has(source.profileId)) continue
      this.poll(`source:${index}`, async () => {
        const { values, at } = await sourceData(source, source.profileId ? this.config.profiles[source.profileId] : undefined)
        const accounts = source.profileId ? { [source.profileId]: values } : record(record(values).accounts)
        const next = new Map<string, Account>()
        for (const [id, value] of Object.entries(accounts)) {
          const account = snapshot(value, at)
          if (account && this.config.profiles[id]) next.set(id, account)
        }
        if (next.size) this.snapshots.set(index, next)
      })
    }
  }

  account(id: string, live: Account | null, refreshNative = false) {
    if (refreshNative && this.config.profiles[id]?.driver === 'codex' && this.codex.readAccount) {
      this.poll(`native:${id}`, async () => {
        const account = await this.codex.readAccount!(this.config.profiles[id])
        if (account) this.native.set(id, account)
        else this.native.delete(id)
      })
    }
    const candidates = [live, this.native.get(id), ...[...this.snapshots.values()].map(source => source.get(id))]
    return candidates.reduce<Account | null>((latest, item) =>
      item && (!latest || (item.quotaAt ?? 0) > (latest.quotaAt ?? 0) ||
        (!latest.quotaAt && !item.quotaAt && item.updatedAt > latest.updatedAt)) ? item : latest, null)
  }

  async close() { await Promise.all(this.work) }
}
