import { randomUUID } from 'node:crypto'
import type { TtsProviderInput } from '../shared/tts.js'
import { transaction, type Db } from './db.js'

export type StoredTtsProvider = TtsProviderInput & { id: string }

type ProviderRow = {
  id: string
  name: string
  kind: TtsProviderInput['kind']
  base_url: string | null
  api_key: string | null
  model: string | null
  voice: string | null
  speed: number | null
  is_default: number
}

function provider(row: ProviderRow): StoredTtsProvider {
  return { id: row.id, name: row.name, kind: row.kind, baseUrl: row.base_url, apiKey: row.api_key,
    model: row.model, voice: row.voice, speed: row.speed ?? 1, default: Boolean(row.is_default) }
}

export class TtsStorage {
  constructor(private readonly db: Db) {}

  list() {
    const rows = this.db.prepare('SELECT * FROM tts_providers ORDER BY created_at, rowid').all() as ProviderRow[]
    return rows.map(provider)
  }

  get(id: string) {
    const row = this.db.prepare('SELECT * FROM tts_providers WHERE id=?').get(id) as ProviderRow | undefined
    return row && provider(row)
  }

  create(input: TtsProviderInput, id: string = randomUUID()) {
    const { name, kind, baseUrl, apiKey, model, voice, speed = 1, default: isDefault } = input
    return transaction(this.db, () => {
      if (isDefault) this.db.exec('UPDATE tts_providers SET is_default=0 WHERE is_default=1')
      this.db.prepare(`INSERT INTO tts_providers(id,name,kind,base_url,api_key,model,voice,speed,is_default,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, name, kind, baseUrl ?? null, apiKey ?? null, model ?? null,
        voice ?? null, speed, Number(Boolean(isDefault)), Date.now())
      return this.get(id)!
    })
  }

  update(id: string, patch: Partial<TtsProviderInput>) {
    return transaction(this.db, () => {
      const current = this.get(id)
      if (!current) return
      const { name, kind, baseUrl, apiKey, model, voice, speed = 1, default: isDefault } = { ...current, ...patch }
      if (patch.default) this.db.prepare('UPDATE tts_providers SET is_default=0 WHERE is_default=1 AND id<>?').run(id)
      this.db.prepare(`UPDATE tts_providers SET name=?,kind=?,base_url=?,api_key=?,model=?,voice=?,speed=?,is_default=?
        WHERE id=?`).run(name, kind, baseUrl ?? null, apiKey ?? null, model ?? null, voice ?? null,
        speed, Number(Boolean(isDefault)), id)
      return this.get(id)!
    })
  }

  delete(id: string) {
    return this.db.prepare('DELETE FROM tts_providers WHERE id=?').run(id).changes > 0
  }
}
