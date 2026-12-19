import { execFile } from 'node:child_process'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProcessProbe } from '../shared/protocol.js'

export type ProbeTarget = {
  key: string
  pid: number | null
  nativeId?: string
  home?: string
  startedAt?: number
}

type ProcEntry = {
  pid: number
  ppid: number
  cpuTicks: number
  ioBytes: number
  cmd: string
  isHelper: boolean
}

type Snapshot = {
  cpuTicks: number
  ioBytes: number
  childCount: number
  leafCommand: string | null
  outputUpdatedAt: number | null
  lastChangeAt: number
  firstSeenAt: number
}

const snapshots = new Map<string, Snapshot>()
const MAX_SNAPSHOTS = 200
const ACTIVE_WINDOW_MS = 5 * 60_000
const REMOTE_CACHE_TTL_MS = 45_000

type RemoteLogCache = {
  line: string | null
  updatedAt: number | null
  fetchedAt: number
  inFlight?: Promise<void>
}
const remoteLogs = new Map<string, RemoteLogCache>()

const HELPER_CMD = /mcp-client\.js|language_server|epmem-live/i
const SHELL_WRAPPER = /^(?:\/(?:usr\/)?bin\/)?(?:ba|da|z)?sh(?:\s+-c)?$/i
const SAFE_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/
const SAFE_LOG_PATH = /^\/[a-zA-Z0-9._/-]+\.log$/

export function extractRemoteLog(cmdline: string): { host: string; logPath: string } | null {
  if (!/\bssh\b/.test(cmdline)) return null
  const logMatch = cmdline.match(/\/[a-zA-Z0-9._/-]+\.log\b/)
  if (!logMatch || !SAFE_LOG_PATH.test(logMatch[0])) return null
  // Tokenize the leading ssh invocation (first line before quotes/heredoc)
  const head = (cmdline.split(/\r?\n/)[0] ?? '').slice(0, 400)
  const tokens = head.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) ?? []
  const sshIdx = tokens.findIndex(t => t === 'ssh' || t.endsWith('/ssh'))
  if (sshIdx < 0) return null
  let host: string | null = null
  const flagsWithArg = new Set(['-o', '-p', '-i', '-l', '-F', '-J', '-W', '-b', '-c', '-D', '-E', '-L', '-m', '-O', '-Q', '-R', '-S', '-w'])
  for (let i = sshIdx + 1; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok === '--') { host = tokens[i + 1] ?? null; break }
    if (flagsWithArg.has(tok)) { i++; continue }
    if (tok.startsWith('-')) continue
    host = tok
    break
  }
  if (!host || !SAFE_HOST.test(host)) return null
  return { host, logPath: logMatch[0] }
}

function cleanLogLine(raw: string): string | null {
  const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean || /^Last progress:/i.test(clean) || /^Created At:/i.test(clean)) return null
  return clean.length > 140 ? clean.slice(0, 139) + '…' : clean
}

function fetchRemoteLog(host: string, logPath: string, now: number): Promise<void> {
  const cacheKey = `${host}:${logPath}`
  const existing = remoteLogs.get(cacheKey)
  if (existing?.inFlight) return existing.inFlight
  const remoteCmd = `stat -c %Y '${logPath}' 2>/dev/null; echo '---PROBE---'; tail -n 6 '${logPath}' 2>/dev/null`
  const task = new Promise<void>(resolve => {
    execFile('ssh', ['-o', 'ConnectTimeout=4', '-o', 'BatchMode=yes', host, remoteCmd], { timeout: 6000, maxBuffer: 16384 }, (err, stdout) => {
      if (!err && stdout) {
        const [meta, body = ''] = stdout.split('---PROBE---')
        const mtimeSec = Number(meta?.trim().split(/\s+/)[0])
        const updatedAt = Number.isFinite(mtimeSec) && mtimeSec > 0 ? mtimeSec * 1000 : null
        const lines = body.split(/\r?\n/)
        let line: string | null = null
        for (let i = lines.length - 1; i >= 0; i--) {
          const parsed = cleanLogLine(lines[i])
          if (parsed) { line = parsed; break }
        }
        remoteLogs.set(cacheKey, { line, updatedAt, fetchedAt: Date.now() })
      } else {
        remoteLogs.set(cacheKey, {
          line: existing?.line ?? null,
          updatedAt: existing?.updatedAt ?? null,
          fetchedAt: Date.now()
        })
      }
      resolve()
    })
  })
  remoteLogs.set(cacheKey, {
    line: existing?.line ?? null,
    updatedAt: existing?.updatedAt ?? null,
    fetchedAt: existing?.fetchedAt ?? now,
    inFlight: task
  })
  return task
}

const PROC_CONCURRENCY = 16

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = next++
      if (idx >= items.length) return
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

async function readText(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8') } catch { return null }
}

function parseStat(raw: string): { ppid: number; cpuTicks: number } | null {
  const closeParen = raw.lastIndexOf(')')
  if (closeParen < 0) return null
  const fields = raw.slice(closeParen + 2).split(' ')
  // fields[0]=state, [1]=ppid, [11]=utime, [12]=stime
  const ppid = Number(fields[1])
  const utime = Number(fields[11])
  const stime = Number(fields[12])
  if (!Number.isFinite(ppid)) return null
  return { ppid, cpuTicks: (Number.isFinite(utime) ? utime : 0) + (Number.isFinite(stime) ? stime : 0) }
}

function parseIoBytes(raw: string | null): number {
  if (!raw) return 0
  let total = 0
  for (const line of raw.split('\n')) {
    if (line.startsWith('rchar:') || line.startsWith('wchar:')) {
      const val = Number(line.split(':')[1]?.trim())
      if (Number.isFinite(val)) total += val
    }
  }
  return total
}

export function sanitizeCommand(cmdline: string): string {
  // Collapse whitespace/newlines and strip inline heredoc script bodies or long tokens
  const firstLine = cmdline.split(/\r?\n/)[0] ?? ''
  const compact = firstLine.replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  // Hide long inline scripts after `<<` or `-c "..."`
  const trimmed = compact
    .replace(/<<['"]?\w+['"]?.*$/, '')
    .replace(/(--(?:token|key|secret|password|auth)[\s=]+)\S+/gi, '$1***')
    .trim()
  return trimmed.length > 96 ? trimmed.slice(0, 95) + '…' : trimmed
}

async function readProcTable(): Promise<Map<number, ProcEntry>> {
  const table = new Map<number, ProcEntry>()
  let entries: string[]
  try { entries = await readdir('/proc') } catch { return table }
  const pidNames = entries.filter(name => /^\d+$/.test(name))
  const parsed = await mapConcurrent(pidNames, PROC_CONCURRENCY, async name => {
    const statRaw = await readText(`/proc/${name}/stat`)
    if (!statRaw) return null
    const parsedStat = parseStat(statRaw)
    if (!parsedStat) return null
    const cmdRaw = await readText(`/proc/${name}/cmdline`)
    const cmd = cmdRaw ? cmdRaw.replace(/\0+/g, ' ').trim() : ''
    return {
      pid: Number(name),
      ppid: parsedStat.ppid,
      cpuTicks: parsedStat.cpuTicks,
      ioBytes: 0,
      cmd,
      isHelper: HELPER_CMD.test(cmd)
    }
  })
  for (const entry of parsed) {
    if (entry) table.set(entry.pid, entry)
  }
  return table
}

async function collectDescendants(rootPid: number, table: Map<number, ProcEntry>): Promise<{ entries: ProcEntry[]; leaf: ProcEntry | null }> {
  const byParent = new Map<number, ProcEntry[]>()
  for (const entry of table.values()) {
    let list = byParent.get(entry.ppid)
    if (!list) { list = []; byParent.set(entry.ppid, list) }
    list.push(entry)
  }
  const result: ProcEntry[] = []
  let leaf: ProcEntry | null = null
  let maxDepth = -1
  const queue: { pid: number; depth: number }[] = [{ pid: rootPid, depth: 0 }]
  const seen = new Set<number>([rootPid])
  while (queue.length) {
    const { pid, depth } = queue.shift()!
    const children = byParent.get(pid)
    if (!children) continue
    for (const child of children) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      if (child.isHelper) continue
      result.push(child)
      const isWrapper = SHELL_WRAPPER.test(child.cmd.split(/\s+/)[0] ?? '') && (byParent.get(child.pid)?.length ?? 0) > 0
      if (!isWrapper && depth + 1 >= maxDepth) {
        maxDepth = depth + 1
        leaf = child
      }
      queue.push({ pid: child.pid, depth: depth + 1 })
    }
  }
  await mapConcurrent(result, PROC_CONCURRENCY, async child => {
    child.ioBytes = parseIoBytes(await readText(`/proc/${child.pid}/io`))
  })
  if (!leaf && result.length) leaf = result[result.length - 1]
  return { entries: result, leaf }
}

async function readTailLine(filePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    const st = await stat(filePath)
    if (!st.size) return null
    const readSize = Math.min(st.size, 4096)
    const buf = Buffer.alloc(readSize)
    handle = await open(filePath, 'r')
    await handle.read(buf, 0, readSize, st.size - readSize)
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const clean = cleanLogLine(lines[i])
      if (!clean) continue
      return clean
    }
  } catch {
    return null
  } finally {
    if (handle !== null) try { await handle.close() } catch {}
  }
  return null
}

async function readAgyLiveOutput(home?: string, nativeId?: string, startedAt?: number): Promise<{ line: string | null; updatedAt: number | null }> {
  if (!home || !nativeId || !/^[a-zA-Z0-9_-]+$/.test(nativeId)) return { line: null, updatedAt: null }
  const base = join(home, '.gemini', 'antigravity-cli', 'brain', nativeId, '.system_generated')
  const candidates: { path: string; mtimeMs: number }[] = []
  const minTime = (startedAt ?? 0) - 5_000

  try {
    const stepDirs = await readdir(join(base, 'steps'))
    await mapConcurrent(stepDirs, PROC_CONCURRENCY, async dir => {
      const p = join(base, 'steps', dir, 'output.txt')
      try {
        const st = await stat(p)
        if (st.isFile() && st.mtimeMs >= minTime) candidates.push({ path: p, mtimeMs: st.mtimeMs })
      } catch {}
    })
  } catch {}

  try {
    const taskFiles = (await readdir(join(base, 'tasks'))).filter(file => file.endsWith('.log'))
    await mapConcurrent(taskFiles, PROC_CONCURRENCY, async file => {
      const p = join(base, 'tasks', file)
      try {
        const st = await stat(p)
        if (st.isFile() && st.mtimeMs >= minTime) candidates.push({ path: p, mtimeMs: st.mtimeMs })
      } catch {}
    })
  } catch {}

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const cand of candidates.slice(0, 3)) {
    const line = await readTailLine(cand.path)
    if (line) return { line, updatedAt: Math.floor(cand.mtimeMs) }
  }
  return { line: null, updatedAt: null }
}

async function probeProcessInternal(target: ProbeTarget, now = Date.now()): Promise<{
  probe: ProcessProbe
  remoteTarget: { host: string; logPath: string } | null
}> {
  const { key, pid, nativeId, home, startedAt } = target
  if (!pid || process.platform !== 'linux') {
    return {
      probe: {
        state: 'idle', pid, childCount: 0, leafCommand: null,
        cpuTicks: 0, ioBytes: 0, lastChangeAt: null,
        outputLine: null, outputUpdatedAt: null, checkedAt: now
      },
      remoteTarget: null
    }
  }

  const [table, liveOutput] = await Promise.all([
    readProcTable(),
    readAgyLiveOutput(home, nativeId, startedAt)
  ])
  const root = table.get(pid)
  const [{ entries, leaf }, rootIoRaw] = await Promise.all([
    root ? collectDescendants(pid, table) : Promise.resolve({ entries: [], leaf: null }),
    root ? readText(`/proc/${pid}/io`) : Promise.resolve(null)
  ])
  const rootIo = parseIoBytes(rootIoRaw)
  const childCount = entries.length
  // When child commands exist, track ONLY child CPU/IO so parent `agy` keepalive ticks
  // cannot mask a dead-hung child process (e.g. stuck `docker exec` with 0% CPU).
  const cpuTicks = childCount > 0
    ? entries.reduce((sum, e) => sum + e.cpuTicks, 0)
    : (root?.cpuTicks ?? 0)
  const ioBytes = childCount > 0
    ? entries.reduce((sum, e) => sum + e.ioBytes, 0)
    : rootIo
  const leafCommand = leaf ? sanitizeCommand(leaf.cmd) || null : null
  let output = liveOutput

  const remoteTarget = leaf ? extractRemoteLog(leaf.cmd) : null
  if (remoteTarget) {
    const cacheKey = `${remoteTarget.host}:${remoteTarget.logPath}`
    const cached = remoteLogs.get(cacheKey)
    if (!cached || (!cached.inFlight && now - cached.fetchedAt >= REMOTE_CACHE_TTL_MS)) {
      void fetchRemoteLog(remoteTarget.host, remoteTarget.logPath, now)
    }
    const fresh = remoteLogs.get(cacheKey)
    if (fresh?.line && (!output.updatedAt || (fresh.updatedAt ?? 0) >= output.updatedAt)) {
      output = { line: fresh.line, updatedAt: fresh.updatedAt }
    }
  }

  const prev = snapshots.get(key)
  let lastChangeAt = prev?.lastChangeAt ?? (output.updatedAt ?? startedAt ?? now)
  if (prev) {
    const changed = cpuTicks > prev.cpuTicks || ioBytes > prev.ioBytes ||
      childCount !== prev.childCount || leafCommand !== prev.leafCommand ||
      (output.updatedAt !== null && output.updatedAt !== prev.outputUpdatedAt)
    if (changed) lastChangeAt = now
  } else if (output.updatedAt && output.updatedAt > lastChangeAt) {
    lastChangeAt = output.updatedAt
  }

  if (snapshots.size >= MAX_SNAPSHOTS && !snapshots.has(key)) {
    const oldest = snapshots.keys().next().value
    if (oldest) snapshots.delete(oldest)
  }
  snapshots.set(key, {
    cpuTicks, ioBytes, childCount, leafCommand,
    outputUpdatedAt: output.updatedAt,
    lastChangeAt,
    firstSeenAt: prev?.firstSeenAt ?? now
  })

  const quietMs = now - Math.max(lastChangeAt, output.updatedAt ?? 0)
  let state: ProcessProbe['state']
  if (childCount > 0 && quietMs < ACTIVE_WINDOW_MS) {
    state = 'active'
  } else if (childCount > 0) {
    state = 'quiet'
  } else if (quietMs < ACTIVE_WINDOW_MS) {
    state = 'active'
  } else {
    state = 'idle'
  }

  return {
    probe: {
      state,
      pid,
      childCount,
      leafCommand,
      cpuTicks,
      ioBytes,
      lastChangeAt,
      outputLine: output.line,
      outputUpdatedAt: output.updatedAt,
      checkedAt: now
    },
    remoteTarget
  }
}

export async function probeProcess(target: ProbeTarget, now = Date.now()): Promise<ProcessProbe> {
  return (await probeProcessInternal(target, now)).probe
}

export async function probeProcessAsync(target: ProbeTarget, now = Date.now()): Promise<ProcessProbe> {
  const { probe: first, remoteTarget } = await probeProcessInternal(target, now)
  if (!target.pid || process.platform !== 'linux') return first
  // If an SSH remote log fetch just started and we have no remote line yet, wait briefly (up to 3s) for the first answer.
  if (remoteTarget) {
    const cached = remoteLogs.get(`${remoteTarget.host}:${remoteTarget.logPath}`)
    if (cached?.inFlight && !cached.line) {
      await Promise.race([cached.inFlight, new Promise<void>(r => setTimeout(r, 3000))])
      return probeProcess(target, Date.now())
    }
  }
  return first
}

export function clearProbeSnapshots() {
  snapshots.clear()
  remoteLogs.clear()
}
