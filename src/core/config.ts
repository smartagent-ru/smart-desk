import { readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { parse } from 'smol-toml'
import { ttsKinds, type TtsProviderInput } from '../shared/tts.js'

export type TtsProviderConfig = Omit<TtsProviderInput, 'apiKey'> & {
  id: string
  apiKeyEnv?: string
  apiKeyFiles: string[]
}

export type Identity = { id: string; displayName?: string }
export const driverNames = ['agy', 'codex', 'claude', 'openai-compat'] as const
export type DriverName = typeof driverNames[number]
export const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Model = { id: string; images?: boolean; contextTokens?: number; efforts?: string[] }
export type Profile = {
  id: string
  label: string
  driver: DriverName
  models: Model[]
  endpoint?: { baseUrl: string; apiKeyEnv?: string; streamUsage: boolean }
  cwd: string
  model?: string
  effort?: string
  env: Record<string, string>
  args: string[]
  users?: string[]
}
export type ImportSource = {
  id: string
  file: string
  title: string
  owner: string
  chatId: string
  profileId: string
  format: 'normalized' | 'claude' | 'codex' | 'agy'
  bridgeSendCommand?: string[]
  nativeId?: string
  aliases: string[]
  attachmentRoot?: string
  cwd?: string
  model?: string
  folder?: string
  pinned?: boolean
  routerLocked?: boolean
  resumeDriver?: DriverName
}

export type QuotaSource = { format?: 'accounts-snapshot'; profileId?: string; file?: string; command?: string[]; cwd: string }

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0
function object(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a TOML table')
  return value as Record<string, unknown>
}
function string(value: unknown, fallback?: string) {
  if (value === undefined && fallback !== undefined) return fallback
  if (!isString(value)) throw new Error('Expected a non-empty configuration string')
  return value
}
function optional(value: unknown) {
  return value === undefined ? undefined : string(value)
}
function strings(value: unknown, fallback: string[] = []) {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || !value.every(isString)) throw new Error('Expected a configuration string array')
  return value
}
function integer(value: unknown, min: number, max: number) {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`Expected an integer between ${min} and ${max}`)
  }
  return number
}

function idleMinutes(value: unknown) {
  const minutes = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0 || minutes > 1440) {
    throw new Error('Expected idle_minutes between 0 and 1440')
  }
  return minutes * 60_000
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  // Explicit environment wins over the local dotenv file in start.sh.
  const path = resolve(env.COCKPIT_CONFIG ?? 'config.toml')
  let raw: Record<string, unknown> = {}
  try {
    raw = parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || env.COCKPIT_CONFIG) throw error
  }
  const server = object(raw.server)
  const auth = object(raw.auth)
  const cli = object(raw.cli)
  const tts = object(raw.tts)
  if (tts.providers !== undefined && !Array.isArray(tts.providers)) throw new Error('Expected tts.providers array')
  const ttsProviders = (tts.providers ?? []).map((entry: unknown): TtsProviderConfig => {
    const provider = object(entry)
    const kind = ttsKinds.find(value => value === provider.kind)
    if (!kind) throw new Error('Unknown TTS provider kind')
    const { speed, default: isDefault } = provider
    if (speed !== undefined && (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0)) {
      throw new Error('Expected a positive TTS speed')
    }
    if (isDefault !== undefined && typeof isDefault !== 'boolean') throw new Error('Expected a boolean TTS default')
    return { id: string(provider.id), name: string(provider.name), kind, baseUrl: optional(provider.base_url),
      apiKeyEnv: optional(provider.api_key_env), apiKeyFiles: strings(provider.api_key_files).map(file => resolve(file)),
      model: optional(provider.model), voice: optional(provider.voice), speed, default: isDefault }
  })
  const binary = (value: unknown, fallback: string) => {
    const name = string(value, fallback)
    return name.includes(sep) ? resolve(name) : name
  }
  const legacy = object(raw.legacy)
  const pollInterval = integer(legacy.poll_interval_ms ?? 0, 0, 2_147_483_647)
  const legacyStatusCommand = strings(legacy.status_command)
  const mode = string(env.COCKPIT_AUTH_MODE ?? auth.mode, 'local')
  if (mode !== 'local' && mode !== 'proxy') throw new Error('auth.mode must be local or proxy')
  const host = string(env.COCKPIT_HOST ?? server.host, '127.0.0.1')
  const loopback = ['127.0.0.1', '::1', 'localhost']
  if (mode === 'local' && !loopback.includes(host)) throw new Error('Local mode requires a loopback bind')
  const acl = Object.fromEntries(Object.entries(object(auth.users)).map(([id, chats]) => [id, strings(chats)]))
  const profiles: Record<string, Profile> = Object.create(null)
  for (const [id, entry] of Object.entries({ default: {}, ...object(raw.profiles) })) {
    const profile = object(entry)
    const profileEnv = Object.fromEntries(
      Object.entries(object(profile.env)).map(([key, value]) => [key, string(value)])
    )
    for (const key of strings(profile.pass_env)) {
      if (env[key] !== undefined) profileEnv[key] = env[key]
    }
    const effort = optional(profile.effort)
    if (effort && !efforts.some(level => level === effort)) throw new Error('Invalid profile effort')
    const cwd = resolve(string((id === 'default' ? env.COCKPIT_CWD : undefined) ?? profile.cwd, '.'))
    const driver = string(profile.driver, 'agy') as DriverName
    if (!driverNames.includes(driver)) throw new Error('Unknown driver')
    const models = Object.entries(object(profile.models)).map(([id, value]): Model => {
      const model = object(value)
      if (model.images !== undefined && typeof model.images !== 'boolean') throw new Error('Expected model.images boolean')
      const levels = model.efforts === undefined ? undefined : strings(model.efforts)
      if (levels?.some(level => !efforts.some(effort => level === effort))) throw new Error('Invalid model effort')
      return { id, images: model.images as boolean | undefined, efforts: levels,
        contextTokens: model.context_tokens === undefined ? undefined : integer(model.context_tokens, 32, 10_000_000) }
    })
    let endpoint: Profile['endpoint']
    if (driver === 'openai-compat') {
      const base = new URL(string(profile.base_url))
      if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
        throw new Error('Invalid OpenAI-compatible base URL')
      }
      endpoint = { baseUrl: base.href.replace(/\/$/, ''), apiKeyEnv: optional(profile.api_key_env),
        streamUsage: profile.stream_usage === true }
      if (!models.length) throw new Error('Configure at least one OpenAI-compatible model')
    }
    const model = optional(profile.model) ?? models[0]?.id
    if (model && models.length && !models.some(entry => entry.id === model)) throw new Error('Default model is missing from the catalog')
    profiles[id] = { id, label: string(profile.label, id), cwd, driver, models, endpoint, model, effort,
      env: profileEnv, args: strings(profile.args), users: profile.users === undefined ? undefined : strings(profile.users) }
  }
  const quotas = object(raw.quotas)
  if (quotas.sources !== undefined && !Array.isArray(quotas.sources)) throw new Error('Expected quotas.sources array')
  const quotaSources: QuotaSource[] = (quotas.sources ?? (quotas.file || quotas.command ? [quotas] : []) as unknown[])
    .map((entry: unknown) => {
      const source = object(entry)
      const profileId = optional(source.profile)
      const file = optional(source.file)
      const format = source.format
      if (format !== undefined && format !== 'accounts-snapshot') throw new Error('Unknown quota source format')
      const command = strings(source.command)
      if (Boolean(file) === Boolean(command.length)) throw new Error('Set exactly one quota file or command')
      if (profileId && !profiles[profileId]) throw new Error('Unknown quota profile')
      return { profileId, format, file: file && resolve(file), command: command.length ? command : undefined,
        cwd: resolve(string(source.cwd, profileId ? profiles[profileId].cwd : '.')) }
    })
  if (legacy.sources !== undefined && !Array.isArray(legacy.sources)) throw new Error('Expected legacy.sources array')
  const sources: ImportSource[] = (legacy.sources ?? [] as unknown[]).map((entry: unknown) => {
    const source = object(entry)
    const profileId = string(source.profile, 'default')
    if (!profiles[profileId]) throw new Error('Unknown import profile')
    const format = string(source.format, 'normalized')
    if (format !== 'normalized' && format !== 'claude' && format !== 'codex' && format !== 'agy') {
      throw new Error('Unknown import format')
    }
    const attachmentRoot = optional(source.attachment_root)
    const cwd = optional(source.cwd)
    const resume = source.resume === true
    if (resume && (format !== profiles[profileId].driver || !source.native_id)) throw new Error('Invalid legacy resume route')
    for (const flag of [source.pinned, source.router_locked, source.resume]) {
      if (flag !== undefined && typeof flag !== 'boolean') throw new Error('Expected a boolean legacy preference')
    }
    const bridgeSendCommand = strings(source.bridge_send_command)
    return { bridgeSendCommand: bridgeSendCommand.length ? bridgeSendCommand : undefined, id: string(source.id), file: resolve(string(source.file)), title: string(source.title),
      owner: string(source.owner, string(auth.local_user, 'local')), chatId: string(source.chat_id),
      nativeId: optional(source.native_id), aliases: strings(source.aliases), profileId, format,
      attachmentRoot: attachmentRoot && resolve(attachmentRoot), cwd: cwd && resolve(cwd),
      model: optional(source.model), folder: optional(source.folder),
      pinned: source.pinned as boolean | undefined, routerLocked: source.router_locked as boolean | undefined,
      resumeDriver: resume ? profiles[profileId].driver : undefined }
  })
  if (new Set(sources.map(source => source.id)).size !== sources.length) throw new Error('Duplicate import source ID')
  const dataDir = resolve(string(env.COCKPIT_DATA_DIR ?? server.data_dir, './var'))
  const displayNames = Object.create(null) as Record<string, string | undefined>
  for (const [id, name] of Object.entries(object(auth.display_names))) displayNames[id] = string(name)
  return {
    host, port: integer(env.COCKPIT_PORT ?? server.port ?? 4310, 0, 65535),
    dataDir, allowedFileRoots: strings(server.allowed_file_roots, [dataDir]).map(path => resolve(path)),
    displayNames,
    idleMs: idleMinutes(env.COCKPIT_IDLE_MINUTES ?? server.idle_minutes ?? 5),
    silentCommandTimeoutMs: integer(env.COCKPIT_SILENT_COMMAND_TIMEOUT_MIN ?? server.silent_command_timeout_min ?? 20, 0, 1440) * 60_000,
    bootstrapPassword: optional(env.COCKPIT_BOOTSTRAP_PASSWORD),
    mode, localUser: string(env.COCKPIT_LOCAL_USER ?? auth.local_user, 'local'),
    trustedProxies: strings(env.COCKPIT_TRUSTED_PROXIES?.split(',').map(s => s.trim()) ?? auth.trusted_proxies, loopback),
    origin: optional(env.COCKPIT_ORIGIN ?? server.origin),
    binaries: {
      agy: binary(env.COCKPIT_AGY_BIN ?? cli.agy, 'agy'),
      codex: binary(env.COCKPIT_CODEX_BIN ?? cli.codex, 'codex'),
      claude: binary(env.COCKPIT_CLAUDE_BIN ?? cli.claude, 'claude')
    },
    profiles, acl, sources, quotaSources, ttsProviders, ttsEnv: (name: string) => env[name],
    legacyPollIntervalMs: pollInterval ? Math.max(1000, pollInterval) : 0,
    legacyStatusCommand: legacyStatusCommand.length ? legacyStatusCommand : undefined
  }
}
export type Config = ReturnType<typeof loadConfig>

export function allowed(config: Config, user: string, chat: { id: string; owner: string }) {
  const grants = Object.hasOwn(config.acl, user) ? config.acl[user] : []
  return chat.owner === user || grants.includes(chat.id)
}
