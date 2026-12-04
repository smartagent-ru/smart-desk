import { readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { parse } from 'smol-toml'

export type Identity = { id: string }
export type Profile = {
  id: string
  label: string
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
  nativeId?: string
  aliases: string[]
  attachmentRoot?: string
}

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
  const binary = (value: unknown, fallback: string) => {
    const name = string(value, fallback)
    return name.includes(sep) ? resolve(name) : name
  }
  const legacy = object(raw.legacy)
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
    if (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new Error('Invalid profile effort')
    const cwd = resolve(string((id === 'default' ? env.COCKPIT_CWD : undefined) ?? profile.cwd, '.'))
    profiles[id] = { id, label: string(profile.label, id), cwd, model: optional(profile.model), effort,
      env: profileEnv, args: strings(profile.args), users: profile.users === undefined ? undefined : strings(profile.users) }
  }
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
    return { id: string(source.id), file: resolve(string(source.file)), title: string(source.title),
      owner: string(source.owner, string(auth.local_user, 'local')), chatId: string(source.chat_id),
      nativeId: optional(source.native_id), aliases: strings(source.aliases), profileId, format,
      attachmentRoot: attachmentRoot && resolve(attachmentRoot) }
  })
  if (new Set(sources.map(source => source.id)).size !== sources.length) throw new Error('Duplicate import source ID')
  return {
    host, port: integer(env.COCKPIT_PORT ?? server.port ?? 4310, 0, 65535),
    dataDir: resolve(string(env.COCKPIT_DATA_DIR ?? server.data_dir, './var')),
    idleMs: integer(env.COCKPIT_IDLE_MINUTES ?? server.idle_minutes ?? 0, 0, 1440) * 60_000,
    mode, localUser: string(env.COCKPIT_LOCAL_USER ?? auth.local_user, 'local'),
    trustedProxies: strings(env.COCKPIT_TRUSTED_PROXIES?.split(',').map(s => s.trim()) ?? auth.trusted_proxies, loopback),
    origin: optional(env.COCKPIT_ORIGIN ?? server.origin),
    binaries: {
      agy: binary(env.COCKPIT_AGY_BIN ?? cli.agy, 'agy'),
      codex: binary(env.COCKPIT_CODEX_BIN ?? cli.codex, 'codex'),
      claude: binary(env.COCKPIT_CLAUDE_BIN ?? cli.claude, 'claude')
    },
    profiles, acl, sources
  }
}
export type Config = ReturnType<typeof loadConfig>

export function allowed(config: Config, user: string, chat: { id: string; owner: string }) {
  const grants = Object.hasOwn(config.acl, user) ? config.acl[user] : []
  return chat.owner === user || grants.includes(chat.id)
}
