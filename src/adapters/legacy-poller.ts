import { stat } from 'node:fs/promises'
import type { Config, ImportSource } from '../core/config.js'
import type { Hub } from '../core/hub.js'
import type { Attachments } from '../storage/attachments.js'
import type { Db } from '../storage/db.js'
import { importJsonl } from './legacy-jsonl.js'

type FileState = {
  sources: ImportSource[]
  stamps: Map<string, string>
  inFlight?: Promise<void>
}

export class LegacyPoller {
  private readonly sending = new Set<string>()
  private readonly paths = new Map<string, FileState>()
  private readonly timers = new Set<NodeJS.Timeout>()
  private periodic?: NodeJS.Timeout
  private closed = false

  constructor(private readonly config: Config, private readonly db: Db, private readonly hub: Hub,
    private readonly files: Attachments) {
    for (const source of config.sources) {
      let state = this.paths.get(source.file)
      if (!state) {
        state = { sources: [], stamps: new Map() }
        this.paths.set(source.file, state)
      }
      state.sources.push(source)
    }
  }

  start() {
    if (!this.paths.size) return
    const poll = async () => {
      for (const state of this.paths.values()) await this.refresh(state)
      if (!this.closed && this.config.legacyPollIntervalMs) {
        this.periodic = setTimeout(() => { void poll() }, this.config.legacyPollIntervalMs).unref()
      }
    }
    void poll()
  }

  async beforeSend(sourceId: string) {
    this.sending.add(sourceId)
    const source = this.config.sources.find(entry => entry.id === sourceId)
    if (source) await this.paths.get(source.file)?.inFlight
  }

  afterSend(sourceId: string, accepted: boolean) {
    this.sending.delete(sourceId)
    if (!accepted) return
    const source = this.config.sources.find(source => source.id === sourceId)
    if (this.closed || !source) return
    const state = this.paths.get(source.file)!
    for (const delay of [600, 1500]) {
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        void this.refresh(state, sourceId)
      }, delay).unref()
      this.timers.add(timer)
    }
  }

  private async refresh(state: FileState, forcedSource?: string) {
    if (forcedSource) while (state.inFlight && !this.closed) await state.inFlight
    if (this.closed || state.inFlight) return
    state.inFlight = this.read(state, forcedSource).catch(error => {
      console.error('Legacy import failed:', (error as NodeJS.ErrnoException).code ?? 'invalid source')
    }).finally(() => { state.inFlight = undefined })
    await state.inFlight
  }

  private async read(state: FileState, forcedSource?: string) {
    const info = await stat(state.sources[0].file)
    const stamp = [info.dev, info.ino, info.size, info.mtimeMs].join(':')
    for (const source of state.sources) {
      if (this.closed) break
      if (this.sending.has(source.id)) continue
      if (source.id !== forcedSource && state.stamps.get(source.id) === stamp) continue
      try {
        const readers = new Set([source.owner])
        for (const [user, grants] of Object.entries(this.config.acl)) {
          if (grants.includes(source.chatId)) readers.add(user)
        }
        const result = await importJsonl(this.db, source, this.hub, this.files, {
          profile: this.config.profiles[source.profileId], readers: [...readers]
        })
        state.stamps.set(source.id, stamp)
        if (result.skipped) console.info('Skipped unsupported or malformed legacy rows:', result.skipped)
      } catch (error) {
        console.error('Legacy import failed:', (error as NodeJS.ErrnoException).code ?? 'invalid source')
      }
    }
  }

  async close() {
    this.closed = true
    clearTimeout(this.periodic)
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    await Promise.all([...this.paths.values()].map(state => state.inFlight))
  }
}
