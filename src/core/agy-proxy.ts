import { readFileSync } from 'node:fs'

export const DEFAULT_AGY_PROXIES_PATH = '/etc/model-router/agy-proxies.json'
export const DEFAULT_AGY_NO_PROXY = [
  'localhost',
  '127.0.0.1',
  '127.0.0.2',
  '::1',
  '127.0.0.0/8',
  '188.40.237.159',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '.local',
  'api.telegram.org',
  'cockpit.aidevtime.com',
  'lite.cockpit.aidevtime.com',
  'aidevtime.com',
  '.aidevtime.com'
] as const
export const AGY_PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy'
] as const

export type AgyProxyInfo = {
  id: string
  hostPort: string
  url: string
  protocol: string
}

export type AgyProxyLookupOptions = {
  account?: string
  home?: string
  proxiesPath?: string
  env?: NodeJS.ProcessEnv
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function resolveAgyAccountName(options: Pick<AgyProxyLookupOptions, 'account' | 'home'> = {}): string {
  const account = (options.account ?? '').trim()
  if (account) return account
  const home = (options.home ?? '').trim().replace(/\/+$/, '')
  if (home === '/root') return 'main'
  const prefix = '/var/lib/agy-accounts/'
  if (home.startsWith(prefix)) {
    const rest = home.slice(prefix.length).split('/', 1)[0]?.trim() ?? ''
    if (rest) return rest
  }
  return ''
}

function safeHostPort(entry: Record<string, unknown>, url: string): string {
  const host = String(entry.host ?? '').trim()
  const port = entry.port
  if (host && port !== undefined && port !== null && String(port).trim()) {
    return `${host}:${String(port).trim()}`
  }
  try {
    const parsed = new URL(url)
    if (parsed.hostname) return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
  } catch {}
  return ''
}

export function getAgyProxyForAccount(options: AgyProxyLookupOptions = {}): AgyProxyInfo | null {
  const account = resolveAgyAccountName(options)
  if (!account) return null
  const env = options.env ?? process.env
  const path = options.proxiesPath || env.AGY_PROXIES_PATH || env.AGY_PROXIES_FILE || DEFAULT_AGY_PROXIES_PATH
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  if (!isPlainObject(data)) return null
  const proxies = data.proxies
  if (!isPlainObject(proxies)) return null
  for (const [proxyId, entry] of Object.entries(proxies)) {
    if (!isPlainObject(entry)) continue
    const assigned = String(entry.assigned_account ?? '').trim()
    if (assigned !== account) continue
    const status = String(entry.status ?? '').trim().toLowerCase()
    if (status === 'disabled') continue
    const url = String(entry.url ?? '').trim()
    if (!url) continue
    return {
      id: proxyId,
      hostPort: safeHostPort(entry, url),
      url,
      protocol: String(entry.protocol ?? '').trim() || 'http'
    }
  }
  return null
}

function mergeNoProxy(env: NodeJS.ProcessEnv): string {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (raw: string | undefined) => {
    for (const part of (raw ?? '').split(',')) {
      const item = part.trim()
      if (!item) continue
      const key = item.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
  }
  add(env.NO_PROXY)
  add(env.no_proxy)
  for (const item of DEFAULT_AGY_NO_PROXY) add(item)
  return out.join(',')
}

export function agyProxyEnv(options: AgyProxyLookupOptions = {}): Record<string, string> {
  const info = getAgyProxyForAccount(options)
  if (!info) return {}
  const env = options.env ?? process.env
  const noProxy = mergeNoProxy(env)
  return {
    ...Object.fromEntries(AGY_PROXY_ENV_KEYS.map(key => [key, info.url])),
    NO_PROXY: noProxy,
    no_proxy: noProxy
  }
}
