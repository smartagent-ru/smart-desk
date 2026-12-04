#!/usr/bin/env node
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import { constants } from 'node:fs'
import { copyFile, mkdir, open, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { parse, stringify } from 'smol-toml'

const fields = ['prefs', 'pinned', 'projects-dir', 'config', 'owner']
const { values } = parseArgs({ options: {
  ...Object.fromEntries(fields.map(key => [key, { type: 'string' }])),
  'dry-run': { type: 'boolean' }
} })

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const firstText = (...values) => values.find(value => typeof value === 'string' && value.trim())?.trim()
const sessionId = entry => firstText(entry, entry?.id, entry?.sessionId, entry?.session_id, entry?.chatId)
const uuidTail = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const stamp = value => createHash('sha256').update(value).digest('hex').slice(0, 24)
const driverNames = ['agy', 'codex', 'claude', 'openai-compat']

function sessions(value) {
  return Array.isArray(value) ? new Map(value.flatMap(item => {
    const id = sessionId(item)
    return id ? [[id, object(item)]] : []
  })) : new Map(Object.entries(object(value)).filter(([, item]) => item !== false && item !== null)
    .map(([id, item]) => [id, typeof item === 'string' ? { title: item } : object(item)]))
}

async function indexProjects(root) {
  const index = new Map()
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && extname(entry.name) === '.jsonl') {
        const stem = basename(entry.name, '.jsonl')
        for (const id of new Set([stem, stem.match(uuidTail)?.[0]].filter(Boolean))) {
          const files = index.get(id) ?? []
          files.push(path)
          index.set(id, files)
        }
      }
    }
  }
  await walk(root)
  return index
}

async function transcript(id, entry, root, index, prefsFile, pinnedFile) {
  const explicit = firstText(entry.jsonl, entry.jsonlPath, entry.transcriptPath, entry.transcript_path,
    entry.sessionFile, entry.filePath, entry.file, entry.path)
  if (explicit) {
    const candidates = isAbsolute(explicit) ? [explicit] :
      [...new Set([root, dirname(prefsFile), dirname(pinnedFile)].map(base => resolve(base, explicit)))]
    for (const file of candidates) {
      if (extname(file) === '.jsonl' && (await stat(file).catch(() => undefined))?.isFile()) return realpath(file)
    }
  }
  const inferred = firstText(entry.nativeId, entry.native_id, id).replace(/^(?:agy|codex|claude):/, '')
  const matches = index.get(inferred) ?? []
  if (matches.length === 1) return realpath(matches[0])
  throw new Error(matches.length ? 'Multiple transcripts match this session' : 'Missing JSONL transcript for this session')
}

async function metadata(file) {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(64 * 1024)
    const { bytesRead } = await handle.read(buffer)
    for (const line of buffer.toString('utf8', 0, bytesRead).split('\n').slice(0, 20)) {
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (!row || typeof row !== 'object') continue
      if (row.type === 'session_meta') return { format: 'codex', ...object(row.payload) }
      if (row.event) return { format: 'agy', ...object(row[row.event]) }
      if (row.sessionId || row.uuid || row.type === 'user' && row.message) return { format: 'claude', ...row }
      if (row.role === 'user' || row.role === 'assistant') return { format: 'normalized', ...row }
    }
    return {}
  } finally { await handle.close() }
}

function route(entry, native, profiles) {
  const selection = object(entry.model)
  const rawModel = firstText(entry.model, selection.id, selection.model, entry.modelId, native.model)
  const known = rawModel?.match(/^([^:]+):(.+)$/)
  const prefix = known && (profiles[known[1]] || driverNames.includes(known[1])) ? known[1] : undefined
  const model = prefix ? known[2] : rawModel
  const explicit = firstText(entry.profileId, entry.profile, selection.profileId, prefix, entry.driver, entry.provider)
  if (explicit && profiles[explicit]) return { profile: explicit, model }
  const driver = explicit ?? (driverNames.includes(native.format) ? native.format : undefined)
  const eligible = Object.entries(profiles).filter(([, value]) => !driver || (value.driver ?? 'agy') === driver)
  const catalog = eligible.filter(([, value]) => model && (value.model === model || Object.hasOwn(value.models ?? {}, model)))
  if (catalog.length === 1) return { profile: catalog[0][0], model }
  if (eligible.length === 1) return { profile: eligible[0][0], model }
  if (catalog.length === 0 && !driver) return { profile: 'default', model }
  throw new Error('Configure a matching profile or specify profileId in the session preferences')
}

async function run() {
  if (fields.some(field => !values[field]?.trim())) {
    throw new Error('Usage: import-legacy-prefs.mjs --prefs PATH --pinned PATH --projects-dir PATH --config PATH --owner USER [--dry-run]')
  }
  const [prefsFile, pinnedFile, root, configFile] = await Promise.all(fields.slice(0, 4).map(key => realpath(values[key])))
  if ([prefsFile, pinnedFile].includes(configFile)) throw new Error('Config must be distinct from legacy inputs')
  const [prefsText, pinnedText, original, index] = await Promise.all([
    readFile(prefsFile, 'utf8'), readFile(pinnedFile, 'utf8'), readFile(configFile, 'utf8'), indexProjects(root)
  ])
  const config = parse(original)
  const prefs = JSON.parse(prefsText)
  const pinned = JSON.parse(pinnedText)
  const byId = sessions(prefs.sessions ?? prefs.sessionPrefs ?? prefs.prefs ?? prefs)
  const pins = sessions(pinned.pinned ?? pinned.pinnedSessions ?? pinned.sessions ?? pinned)
  for (const [id, entry] of byId) if (entry.pinned === true && !pins.has(id)) pins.set(id, {})
  const folders = Array.isArray(prefs.folders) ? Object.fromEntries(prefs.folders.filter(folder => folder?.id)
    .map(folder => [folder.id, folder])) : object(prefs.folders)
  const profiles = Object.assign(Object.create(null), { default: {} }, config.profiles)
  config.legacy ??= {}
  const previous = config.legacy.sources ?? []
  if (!Array.isArray(previous)) throw new Error('Expected legacy.sources array')
  const sources = [...previous]
  const seen = new Set()
  let failed = 0
  let imported = 0
  for (const [id, pin] of pins) {
    const entry = { ...pin, ...byId.get(id) }
    try {
      const file = await transcript(id, entry, root, index, prefsFile, pinnedFile)
      const native = await metadata(file)
      const { profile, model } = route(entry, native, profiles)
      const folderEntry = folders[firstText(entry.folderId, entry.folder)]
      const folder = firstText(entry.folderName, entry.folder?.name, folderEntry?.name, folderEntry,
        entry.folder, entry.projectName)
      const format = firstText(entry.format, native.format, profiles[profile].driver, 'agy')
      if (!['normalized', 'agy', 'codex', 'claude'].includes(format)) throw new Error('Unknown legacy transcript format')
      const nativeId = firstText(entry.nativeId, entry.native_id, native.sessionId, native.conversation_id,
        native.format === 'codex' ? native.id : undefined, basename(file, '.jsonl').match(uuidTail)?.[0],
        id.replace(/^(?:agy|codex|claude):/, ''))
      const stable = `legacy-${stamp(JSON.stringify([values.owner, id]))}`
      const old = sources.find(source => source.id === stable || ((source.owner ?? config.auth?.local_user ?? 'local') === values.owner &&
        (resolve(source.file) === file || source.native_id === nativeId && source.format === format)))
      if (old && seen.has(old.id)) {
        old.aliases = [...new Set([...(old.aliases ?? []), id])]
        continue
      }
      const title = firstText(entry.title, entry.name, entry.customTitle, entry.label, id).slice(0, 160)
      const cwd = firstText(entry.cwd, entry.workingDirectory, native.cwd)
      const resume = format === (profiles[profile].driver ?? 'agy') && format === native.format
      const source = { ...old, id: old?.id ?? stable, chat_id: old?.chat_id ?? stable, title, owner: values.owner, file, profile,
        format, native_id: nativeId, aliases: [...new Set([...(old?.aliases ?? []), id])], pinned: true,
        router_locked: entry.routerLocked === true || entry.router_locked === true, resume,
        ...(cwd && { cwd: resolve(root, cwd) }), ...(model && { model }), ...(folder && { folder: folder.slice(0, 100) }) }
      if (old) sources[sources.indexOf(old)] = source
      else sources.push(source)
      imported++
      seen.add(source.id)
    } catch (error) {
      failed++
      console.error(`Session ${imported + failed}: ${error.code ?? error.message}`)
    }
  }
  if (failed) throw new Error(`${failed} pinned sessions could not be resolved`)
  const changed = !isDeepStrictEqual(structuredClone(previous), structuredClone(sources))
  if (changed && !values['dry-run']) {
    config.legacy.sources = sources
    const text = stringify(config)
    parse(text)
    const backup = `${configFile}.bak-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`
    const directory = `${configFile}.import-${randomUUID()}`
    await mkdir(directory, { mode: 0o700 })
    try {
      const temporary = resolve(directory, 'config.toml')
      const { mode } = await stat(configFile)
      const pending = await open(temporary, 'wx', mode & 0o777)
      try { await pending.writeFile(text); await pending.chmod(mode & 0o777); await pending.sync() }
      finally { await pending.close() }
      if (await readFile(configFile, 'utf8') !== original) throw new Error('Config changed during import; retry')
      await copyFile(configFile, backup, constants.COPYFILE_EXCL)
      await rename(temporary, configFile)
    } finally { await rm(directory, { recursive: true, force: true }) }
  }
  console.log(JSON.stringify({ imported, changed, dryRun: values['dry-run'] === true }))
}

run().catch(error => { console.error(error.message); process.exitCode = 1 })
