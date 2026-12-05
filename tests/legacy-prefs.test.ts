import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { importJsonl } from '../src/adapters/legacy-jsonl.js'
import { loadConfig } from '../src/core/config.js'
import { openDb } from '../src/storage/db.js'
import { chatById } from '../src/storage/history.js'
import { scratch } from './helpers.mjs'

const exec = promisify(execFile)

test('Wave 2: legacy preference CLI previews, merges and imports synthetic pinned sessions', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const prefs = join(directory, 'session prefs.json')
  const pinned = join(directory, 'pins.json')
  const projects = join(directory, 'projects')
  const project = join(projects, 'fixture')
  const configFile = join(directory, 'test.toml')
  await mkdir(project, { recursive: true })
  const nativeId = 'c0ffee00-1000-4000-8000-000000000001'
  const transcript = join(project, `rollout-fixture-${nativeId}.jsonl`)
  const legacyRows = [
    { type: 'session_meta', payload: { id: nativeId, cwd: project } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fixture history' }] } }
  ].map(row => JSON.stringify(row)).join('\n') + '\n'
  const original = `[profiles.fixture]
driver = "codex"
model = "fixture-model"

[[legacy.sources]]
id = "existing-source"
chat_id = "existing-chat"
title = "Previously imported"
file = ${JSON.stringify(transcript)}
profile = "fixture"
format = "codex"
`
  const legacyPrefs = JSON.stringify({ folders: { fixtures: { name: 'Проект' } }, sessions: {
    [nativeId]: { title: 'Закреплённый чат', model: 'fixture:fixture-model', folderId: 'fixtures', routerLocked: true },
    'alternate-id': { nativeId },
    'ignored-id': { title: 'Not pinned' }
  } })
  await Promise.all([writeFile(transcript, legacyRows), writeFile(configFile, original), writeFile(prefs, legacyPrefs),
    writeFile(pinned, JSON.stringify({ pinned: [nativeId, 'alternate-id'] }))])
  const args = ['scripts/import-legacy-prefs.mjs', '--prefs', prefs, '--pinned', pinned, '--projects-dir', projects,
    '--config', configFile, '--owner', 'local']
  const run = async (...flags: string[]) => JSON.parse((await exec(process.execPath, [...args, ...flags])).stdout)
  assert.deepEqual(await run('--dry-run'), { imported: 1, changed: true, dryRun: true })
  assert.equal(await readFile(configFile, 'utf8'), original)
  assert.equal((await readdir(directory)).filter(name => name.includes('.bak-')).length, 0)
  const db = openDb(directory)
  t.after(() => db.close())
  const load = () => loadConfig({ COCKPIT_CONFIG: configFile })
  assert.equal((await importJsonl(db, load().sources[0])).inserted, 1)
  assert.deepEqual(await run(), { imported: 1, changed: true, dryRun: false })
  const backups = (await readdir(directory)).filter(name => name.includes('.bak-'))
  assert.equal(backups.length, 1)
  assert.equal(await readFile(join(directory, backups[0]), 'utf8'), original)
  const { sources } = load()
  assert.equal(sources.length, 1)
  const [source] = sources
  assert.deepEqual([source.chatId, source.title, source.profileId, source.model, source.resumeDriver, source.nativeId, source.cwd],
    ['existing-chat', 'Закреплённый чат', 'fixture', 'fixture-model', 'codex', nativeId, project])
  assert.deepEqual(source.aliases, [nativeId, 'alternate-id'])
  const after = await readFile(configFile, 'utf8')
  assert.deepEqual(await run(), { imported: 1, changed: false, dryRun: false })
  assert.equal(await readFile(configFile, 'utf8'), after)
  assert.equal(await readFile(prefs, 'utf8'), legacyPrefs)
  assert.equal(await readFile(transcript, 'utf8'), legacyRows)
  assert.equal((await importJsonl(db, source)).inserted, 0)
  const chat = chatById(db, source.chatId)!
  assert.ok(chat.pinned_at)
  assert.equal(chat.router_locked, 1)
  assert.equal(db.prepare('SELECT name FROM folders WHERE id=?').get(chat.folder!)?.name, 'Проект')
  db.prepare('UPDATE chats SET title=? WHERE id=?').run('Changed in Lite', source.chatId)
  await importJsonl(db, source)
  assert.equal(chatById(db, source.chatId)?.title, 'Changed in Lite')
  await writeFile(pinned, JSON.stringify({ pinned: [nativeId, 'missing-fixture'] }))
  await assert.rejects(run(), /pinned sessions could not be resolved/)
  assert.equal(await readFile(configFile, 'utf8'), after)
  assert.equal((await readdir(directory)).filter(name => name.includes('.bak-')).length, 1)
})

test('Legacy folders and short names import through explicit CLI paths', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const paths = Object.fromEntries(['prefs', 'pinned', 'folders', 'names', 'config', 'db']
    .map(key => [key, join(directory, key)]))
  const ids = ['fixture-first', 'fixture-second', 'fixture-unfiled']
  const project = join(directory, 'projects')
  await mkdir(project)
  const prefs = JSON.stringify(Object.fromEntries(ids.map(id => [id, { title: `Long system title for ${id}` }])))
  const folders = JSON.stringify({
    folders: [{ id: 'target', name: 'Проект' }, { id: 'empty', name: 'Избранное' }],
    assignments: { [ids[0]]: 'target', [ids[1]]: 'target' },
    orders: { target: [ids[2], ids[1], 'unavailable-fixture', ids[0]] }
  })
  const names = JSON.stringify({ [ids[0]]: { name: 'Первый', updatedAt: 1 }, [ids[1]]: 'Второй' })
  await Promise.all([
    ...ids.map(id => writeFile(join(project, id + '.jsonl'), JSON.stringify({ sessionId: id }) + '\n')),
    ...Object.entries({ prefs, folders, names, pinned: JSON.stringify(ids),
      config: '[profiles.default]\ndriver = "claude"\n' }).map(([key, value]) => writeFile(paths[key], value))
  ])
  const args = ['scripts/import-legacy-prefs.mjs', '--projects-dir', project, '--owner', 'local',
    ...Object.entries(paths).flatMap(([key, path]) => ['--' + key, path])]
  const run = async (...flags: string[]) => JSON.parse((await exec(process.execPath, [...args, ...flags])).stdout)
  assert.deepEqual(await run('--dry-run'), { imported: 3, changed: true, dryRun: true })
  assert.ok(!(await readdir(directory)).includes('db'))
  assert.deepEqual(await run(), { imported: 3, changed: true, dryRun: false })
  const { sources } = loadConfig({ COCKPIT_CONFIG: paths.config })
  assert.deepEqual(sources.map(source => [source.title, source.folder]), [
    ['Первый', 'Проект'], ['Второй', 'Проект'], ['Long system title for fixture-unfiled', undefined]
  ])
  const db = new DatabaseSync(paths.db)
  t.after(() => db.close())
  const positions = () => db.prepare(`SELECT chats.title,folders.name AS folder,chats.sort_order AS position
    FROM chats LEFT JOIN folders ON folders.id=chats.folder ORDER BY chats.title`).all().map(row => ({ ...row }))
  const expected = [
    { title: 'Long system title for fixture-unfiled', folder: null, position: 0 },
    { title: 'Второй', folder: 'Проект', position: 0 },
    { title: 'Первый', folder: 'Проект', position: 1 }
  ]
  assert.deepEqual(positions(), expected)
  assert.deepEqual(db.prepare('SELECT name,sort_order FROM folders ORDER BY sort_order').all()
    .map(row => [row.name, row.sort_order]), [['Проект', 0], ['Избранное', 1]])
  for (const source of sources) await importJsonl(db, source)
  assert.deepEqual(positions(), expected)
  await writeFile(paths.names, JSON.stringify({ [ids[0]]: 'Короткое имя', [ids[1]]: 'Второй' }))
  assert.equal((await run()).changed, true)
  assert.ok(positions().some(row => row.title === 'Короткое имя' && row.position === 1))
  assert.deepEqual(await run(), { imported: 3, changed: false, dryRun: false })
  assert.equal(await readFile(paths.folders, 'utf8'), folders)
  assert.equal(await readFile(paths.prefs, 'utf8'), prefs)
})
