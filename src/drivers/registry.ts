import type { Config, DriverName, Profile } from '../core/config.js'
import type { Db } from '../storage/db.js'
import { AgyDriver, agyCapabilities } from './agy.js'
import { ClaudeDriver, claudeCapabilities } from './claude.js'
import { CodexDriver, codexCapabilities } from './codex.js'
import { OpenAiCompatDriver, compatCapabilities } from './openai-compat.js'
import type { Capabilities, Driver } from './types.js'

export function createDrivers(config: Config, db: Db, agy?: Driver): Record<DriverName, Driver> {
  return { agy: agy ?? new AgyDriver(config.binaries.agy), codex: new CodexDriver(config.binaries.codex, config.dataDir),
    claude: new ClaudeDriver(config.binaries.claude), 'openai-compat': new OpenAiCompatDriver(db) }
}
const defaults = { agy: agyCapabilities, codex: codexCapabilities, claude: claudeCapabilities, 'openai-compat': compatCapabilities }

export function modelCapabilities(profile: Profile, model?: string | null, base: Capabilities = defaults[profile.driver]) {
  const entry = profile.models.find(item => item.id === model)
  return { ...base, images: entry?.images ?? base.images,
    contextUsage: profile.endpoint ? profile.endpoint.streamUsage : base.contextUsage,
    efforts: entry?.efforts ?? (profile.driver === 'openai-compat' ? [] : ['low', 'medium', 'high', 'xhigh', 'max']) }
}
