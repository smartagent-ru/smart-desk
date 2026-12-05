#!/usr/bin/env node
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import { constants, renameSync } from 'node:fs'
import { copyFile, mkdir, open, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { parse, stringify } from 'smol-toml'

const required = ['prefs', 'pinned', 'projects-dir', 'config', 'owner']
const { values } = parseArgs({ options: {
  ...Object.fromEntries([...required, 'folders', 'names', 'db'].map(key => [key, { type: 'string' }])),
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

function legacyLayout(value) {
  const entries = Array.isArray(value.folders) ? value.folders.map(folder => [folder?.id, folder]) :
    Object.entries(object(value.folders))
  const folders = new Map(entries.flatMap(([id, folder]) => {
    const name = firstText(folder?.name, folder)
    return typeof id === 'string' && id && name ? [[id, name.slice(0, 100)]] : []
  }))
  const assignments = object(value.assignments)
  const orders = new Map(Object.entries(object(value.orders)).map(([folder, ids]) =>
    [folder === '' || folder === 'unfiled' && !folders.has(folder) ? null : folder,
      new Map((Array.isArray(ids) ? [...new Set(ids)] : []).map((id, index) => [id, index]))]))
  return {
    folders,
    folderFor: ids => ids.map(id => Object.hasOwn(assignments, id) ? assignments[id] : null)
      .find(folder => folders.has(folder)) ?? null,
    position: (folder, ids) => Math.min(...ids.map(id => orders.get(folder)?.get(id) ?? Infinity)),
    hasChat: id => Object.hasOwn(assignments, id) || [...orders.values()].some(order => order.has(id))
  }
}

function sourceIds(source) {
  return [...(source.aliases ?? []), source.native_id, source.chat_id, source.id].filter(Boolean)
}

function saveDatabase(db, createChat, sources, owner, names, layout) {
  const folders = new Map()
  if (layout) {
    const byName = db.prepare('SELECT id FROM folders WHERE owner=? AND name=?')
    const save = db.prepare(`INSERT INTO folders(id,owner,name,sort_order,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,sort_order=excluded.sort_order,updated_at=excluded.updated_at
      WHERE folders.owner=excluded.owner AND (folders.name<>excluded.name OR folders.sort_order<>excluded.sort_order)`)
    for (const [order, [key, name]] of [...layout.folders].entries()) {
      const id = byName.get(owner, name)?.id ?? `legacy-folder-${stamp(JSON.stringify([owner, key]))}`
      save.run(id, owner, name, order, Date.now())
      folders.set(key, id)
    }
  }

  const byChat = new Map()
  const lookup = db.prepare('SELECT owner FROM chats WHERE id=?')
  for (const source of sources) {
    const id = source.chat_id ?? source.id
    const existing = lookup.get(id)
    if (!existing) createChat(db, { id, title: source.title, owner, profileId: source.profile ?? 'default' })
    if (!existing || existing.owner === owner) {
      byChat.set(id, { title: source.title, ids: [...(byChat.get(id)?.ids ?? []), ...sourceIds(source)] })
    }
  }
  const aliases = db.prepare(`SELECT alias AS id FROM chat_aliases WHERE chat_id=?
    UNION SELECT native_id FROM session_segments WHERE chat_id=? AND native_id IS NOT NULL`)
  const setTitle = db.prepare('UPDATE chats SET title=? WHERE id=? AND title<>?')
  const setOrder = db.prepare('UPDATE chats SET folder=?,sort_order=? WHERE id=? AND (folder IS NOT ? OR sort_order<>?)')
  const groups = new Map()
  for (const chat of db.prepare(`SELECT id,folder FROM chats WHERE owner=? AND deleted_at IS NULL
    ORDER BY sort_order ASC,updated_at DESC,id`).all(owner)) {
    const source = byChat.get(chat.id)
    const ids = [...(source?.ids ?? []), chat.id, ...aliases.all(chat.id, chat.id).map(alias => alias.id)]
    const title = names(ids) ?? source?.title
    if (title) setTitle.run(title, chat.id, title)
    if (!layout) continue
    const managed = Boolean(source || ids.some(layout.hasChat))
    const key = managed ? layout.folderFor(ids) : null
    const folder = managed ? folders.get(key) ?? null : chat.folder
    const group = groups.get(folder) ?? []
    group.push({ id: chat.id, position: managed ? layout.position(key, ids) : Infinity })
    groups.set(folder, group)
  }
  for (const [folder, chats] of groups) {
    chats.sort((a, b) => a.position - b.position)
    chats.forEach((chat, order) => setOrder.run(folder, order, chat.id, folder, order))
  }
}

async function run() {
  if (required.some(field => !values[field]?.trim())) {
    throw new Error('Usage: import-legacy-prefs.mjs --prefs PATH --pinned PATH --projects-dir PATH --config PATH --owner USER [--folders PATH] [--names PATH] [--db PATH] [--dry-run]')
  }
  const optionalFile = key => values[key] === undefined ? undefined : realpath(values[key])
  const [prefsFile, pinnedFile, root, configFile, foldersFile, namesFile] = await Promise.all([
    ...required.slice(0, 4).map(key => realpath(values[key])), optionalFile('folders'), optionalFile('names')
  ])
  const inputs = [prefsFile, pinnedFile, foldersFile, namesFile]
  if (inputs.includes(configFile)) throw new Error('Config must be distinct from legacy inputs')
  const dbPath = values.db === undefined ? undefined : await realpath(values.db).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return resolve(values.db)
  })
  if (dbPath && [...inputs, configFile].includes(dbPath)) throw new Error('Database must be distinct from legacy inputs and config')
  const readJson = async path => path ? JSON.parse(await readFile(path, 'utf8')) : undefined
  const [prefs, pinned, original, index, foldersJson, namesJson] = await Promise.all([
    readJson(prefsFile), readJson(pinnedFile), readFile(configFile, 'utf8'), indexProjects(root),
    readJson(foldersFile), readJson(namesFile)
  ])
  const config = parse(original)
  const layout = foldersFile && legacyLayout(object(foldersJson))
  const shortNames = object(namesJson?.names ?? namesJson)
  const names = ids => firstText(...ids.map(id => {
    const entry = Object.hasOwn(shortNames, id) ? shortNames[id] : undefined
    return firstText(entry, entry?.name, entry?.title)
  }))?.slice(0, 160)
  const byId = sessions(prefs.sessions ?? prefs.sessionPrefs ?? prefs.prefs ?? prefs)
  const pins = sessions(pinned.pinned ?? pinned.pinnedSessions ?? pinned.sessions ?? pinned)
  for (const [id, entry] of byId) if (entry.pinned === true && !pins.has(id)) pins.set(id, {})
  const folders = Array.isArray(prefs.folders) ? Object.fromEntries(prefs.folders.filter(folder => folder?.id)
    .map(folder => [folder.id, folder])) : object(prefs.folders)
  const profiles = Object.assign(Object.create(null), { default: {} }, config.profiles)
  config.legacy ??= {}
  const previous = config.legacy.sources ?? []
  if (!Array.isArray(previous)) throw new Error('Expected legacy.sources array')
  const sources = structuredClone(previous)
  const belongsToOwner = source => (source.owner ?? config.auth?.local_user ?? 'local') === values.owner
  const seen = new Set()
  let failed = 0
  let imported = 0
  for (const [id, pin] of pins) {
    const entry = { ...pin, ...byId.get(id) }
    try {
      const configured = sources.find(source => belongsToOwner(source) && sourceIds(source).includes(id))
      if (configured && (layout || namesFile)) {
        if (!seen.has(configured.id)) imported++
        seen.add(configured.id)
        continue
      }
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
      const old = sources.find(source => source.id === stable || (belongsToOwner(source) &&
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
  const owned = sources.filter(belongsToOwner)
  for (const source of owned) {
    const ids = sourceIds(source)
    source.title = names(ids) ?? source.title
    if (layout) {
      const folder = layout.folders.get(layout.folderFor(ids))
      if (folder) source.folder = folder
      else delete source.folder
    }
  }
  const changed = !isDeepStrictEqual(structuredClone(previous), sources)
  if (!values['dry-run'] && (changed || dbPath)) {
    let directory
    let temporary
    try {
      if (changed) {
        config.legacy.sources = sources
        const text = stringify(config)
        parse(text)
        directory = `${configFile}.import-${randomUUID()}`
        await mkdir(directory, { mode: 0o700 })
        temporary = resolve(directory, 'config.toml')
        const { mode } = await stat(configFile)
        const pending = await open(temporary, 'wx', mode & 0o777)
        try { await pending.writeFile(text); await pending.chmod(mode & 0o777); await pending.sync() }
        finally { await pending.close() }
      }
      const loaded = dbPath ? await import('tsx/esm/api').then(async ({ tsImport }) => ({
        ...await tsImport('../src/storage/db.ts', import.meta.url),
        ...await tsImport('../src/storage/history.ts', import.meta.url)
      })) : undefined
      if (await readFile(configFile, 'utf8') !== original) throw new Error('Config changed during import; retry')
      if (temporary) {
        const backup = `${configFile}.bak-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`
        await copyFile(configFile, backup, constants.COPYFILE_EXCL)
      }
      const publish = () => { if (temporary) renameSync(temporary, configFile) }
      if (loaded) {
        const db = loaded.openDbFile(dbPath)
        try {
          loaded.transaction(db, () => {
            saveDatabase(db, loaded.createChat, owned, values.owner, names, layout)
            publish()
          })
        } finally { db.close() }
      } else publish()
    } finally { if (directory) await rm(directory, { recursive: true, force: true }) }
  }
  console.log(JSON.stringify({ imported, changed, dryRun: values['dry-run'] === true }))
}

run().catch(error => { console.error(error.message); process.exitCode = 1 })
