import type { Draft } from '../shared/protocol'
import { api, ApiError } from './api'

export const emptyDraft: Draft = { revision: 0, text: '', quote: null, attachments: [] }
type Edit = Partial<Omit<Draft, 'revision'>>
type Entry = { draft: Draft; dirty: boolean; loaded: boolean; epoch: number; conflict: boolean;
  saving?: Promise<Draft>; loading?: Promise<Draft>; settling?: Promise<void>;
  savedRevision?: number; remote?: Draft; timer?: number }

const sameContent = (a: Draft, b: Draft) => a.text === b.text && a.quote?.messageId === b.quote?.messageId &&
  a.attachments.length === b.attachments.length && a.attachments.every((file, index) => file === b.attachments[index])

export class Drafts {
  private disposed = false
  private entries = new Map<string, Entry>()
  constructor(private readonly redraw: () => void, private readonly report: (error: unknown) => void) {}

  dispose() {
    this.disposed = true
    for (const entry of this.entries.values()) window.clearTimeout(entry.timer)
  }

  private entry(id: string) {
    let entry = this.entries.get(id)
    if (!entry) {
      entry = { draft: { ...emptyDraft }, dirty: false, loaded: false, epoch: 0, conflict: false }
      this.entries.set(id, entry)
    }
    return entry
  }
  get(id: string) { return this.entry(id).draft }
  conflicted(id: string) { return this.entry(id).conflict }

  async load(id: string) {
    const entry = this.entry(id)
    if (entry.loading) return entry.loading
    entry.loading = api.draft(id).then(draft => {
      if (!entry.settling && !entry.loaded && entry.dirty) {
        entry.draft = { ...entry.draft, revision: draft.revision }
        if (draft.text || draft.quote || draft.attachments.length) entry.conflict = true
      } else this.receive(id, draft)
      entry.loaded = true
      return entry.draft
    }).finally(() => { entry.loading = undefined; this.redraw() })
    return entry.loading
  }

  update(id: string, change: Edit) {
    const entry = this.entry(id)
    entry.draft = { ...entry.draft, ...change }
    entry.dirty = true
    entry.epoch++
    this.redraw()
    this.resumeSave(id)
  }

  cancelTimer(id: string) {
    const entry = this.entry(id)
    window.clearTimeout(entry.timer)
    entry.timer = undefined
  }

  resumeSave(id: string) {
    this.cancelTimer(id)
    const entry = this.entry(id)
    if (entry.dirty && !entry.conflict) entry.timer = window.setTimeout(() => { void this.save(id).catch(this.report) }, 260)
  }

  receive(id: string, incoming: Draft) {
    const entry = this.entry(id)
    if (entry.settling) {
      if (!entry.remote || incoming.revision > entry.remote.revision) entry.remote = incoming
      return
    }
    if (incoming.revision <= entry.draft.revision || entry.dirty || entry.saving) return
    entry.loaded = true
    entry.draft = incoming
    this.redraw()
  }

  async save(id: string): Promise<Draft> {
    const entry = this.entry(id)
    this.cancelTimer(id)
    if (this.disposed) return entry.draft
    if (entry.settling) {
      await entry.settling
      return this.save(id)
    }
    if (entry.saving) {
      await entry.saving
      return this.save(id)
    }
    if (!entry.loaded) await this.load(id)
    if (entry.saving || entry.settling) return this.save(id)
    if (this.disposed || !entry.dirty || entry.conflict) return entry.draft
    const version = entry.epoch
    const snapshot = { ...entry.draft }
    entry.saving = api.saveDraft(id, snapshot).then(stored => {
      entry.savedRevision = stored.revision
      const current = entry.epoch === version
      entry.draft = current ? stored : { ...entry.draft, revision: stored.revision }
      if (current) entry.dirty = false
      return entry.draft
    }).catch(error => {
      if (error instanceof ApiError && error.status === 409 && error.data.draft) {
        entry.draft = { ...entry.draft, revision: (error.data.draft as Draft).revision }
        entry.conflict = true
        return entry.draft
      }
      throw error
    }).finally(() => { entry.saving = undefined; this.redraw() })
    return entry.saving
  }

  async resolve(id: string, keep: boolean) {
    const entry = this.entry(id)
    entry.conflict = false
    if (keep) return this.save(id)
    entry.dirty = false
    entry.draft = await api.draft(id)
    this.redraw()
    return entry.draft
  }

  async sent(id: string, sent: Draft) {
    const entry = this.entry(id)
    const unchanged = sameContent(entry.draft, sent)
    if (unchanged) {
      this.cancelTimer(id)
      entry.draft = { ...emptyDraft, revision: entry.draft.revision }
      entry.conflict = false
      entry.dirty = false
      entry.epoch++
      this.redraw()
    } else entry.dirty = true

    const previous = entry.settling
    const saving = entry.saving
    const settling = (async () => {
      await previous?.catch(() => undefined)
      await saving?.catch(() => undefined)
      if (this.disposed) return
      let remote = await api.draft(id)
      if (entry.remote && entry.remote.revision > remote.revision) remote = entry.remote
      const ownSave = remote.revision === entry.savedRevision
      // The PUT may have advanced the revision before the message was enqueued.
      if (ownSave && unchanged && !entry.dirty && remote.revision > sent.revision && !sameContent(remote, emptyDraft)) {
        try {
          remote = await api.saveDraft(id, { ...emptyDraft, revision: remote.revision })
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 409 && error.data.draft)) throw error
          remote = error.data.draft as Draft
        }
      }
      if (entry.remote && entry.remote.revision > remote.revision) remote = entry.remote
      entry.loaded = true
      entry.draft = { ...entry.draft, revision: remote.revision }
      entry.conflict = !sameContent(remote, emptyDraft) && remote.revision !== entry.savedRevision
      if (sameContent(entry.draft, remote)) entry.dirty = false
    })().finally(() => {
      if (entry.settling !== settling) return
      entry.settling = undefined
      entry.remote = undefined
      this.resumeSave(id)
      this.redraw()
    })
    entry.settling = settling
    await settling
  }
}
