import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { createServer } from '../src/server/index.js'
import { fixture, scratch } from './helpers.mjs'

test('profile PUT saves the route and lock atomically and PATCH can enable failover again', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const configPath = join(directory, 'config.toml')
  await writeFile(configPath, `
[profiles.default]
driver = "agy"
model = "fixture-original"

[profiles.target]
driver = "agy"
models = { "fixture-target" = {}, "fixture-other" = {} }
`)
  const config = loadConfig({ COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy', COCKPIT_AGY_BIN: fixture })
  const { app, db } = await createServer(config)
  t.after(() => app.close())
  const headers = { 'x-cockpit-user': 'alice' }
  const created = await app.inject({ method: 'POST', url: '/api/chats', headers, payload: { title: 'Model menu' } })
  assert.equal(created.statusCode, 201, created.body)
  const { id } = created.json()
  const url = `/api/chats/${id}`
  const put = (payload: object) => app.inject({ method: 'PUT', url: url + '/profile', headers, payload })
  const chatRow = db.prepare('SELECT profile_id,selected_model,router_locked FROM chats WHERE id=?')
  const chatEvents = db.prepare("SELECT COUNT(*) AS count FROM events WHERE chat_id=? AND type='chat'")
  const segments = db.prepare('SELECT COUNT(*) AS count FROM session_segments WHERE chat_id=?')

  // Detect even a transient partial update inside the transaction.
  db.exec(`
    CREATE TEMP TRIGGER fixture_atomic_route_lock BEFORE UPDATE ON chats
    WHEN OLD.profile_id = 'default'
      AND (NEW.profile_id IS NOT 'target' OR NEW.selected_model IS NOT 'fixture-target' OR NEW.router_locked IS NOT 1)
    BEGIN SELECT RAISE(ABORT, 'route and lock must change together'); END;
  `)
  const route = { profileId: 'target', model: 'fixture-target' }
  const startEvents = Number(chatEvents.get(id)?.count)
  const changed = await put({ ...route, routerLocked: true })
  assert.equal(changed.statusCode, 200, changed.body)
  const get = await app.inject({ url, headers })
  assert.equal(get.statusCode, 200, get.body)
  const { profileId, model, routerLocked } = get.json()
  assert.deepEqual({ profileId, model, routerLocked }, { ...route, routerLocked: true })
  assert.deepEqual({ ...chatRow.get(id) }, { profile_id: 'target', selected_model: 'fixture-target', router_locked: 1 })
  assert.equal(chatEvents.get(id)?.count, startEvents + 1)

  const other = { profileId: 'target', model: 'fixture-other' }
  const legacy = await put(other)
  assert.equal(legacy.statusCode, 200, legacy.body)
  assert.equal(legacy.json().model, other.model)
  assert.equal(legacy.json().routerLocked, true)

  const unlocked = await app.inject({ method: 'PATCH', url, headers, payload: { routerLocked: false } })
  assert.equal(unlocked.statusCode, 200, unlocked.body)
  assert.equal(unlocked.json().routerLocked, false)
  assert.equal(chatRow.get(id)?.router_locked, 0)

  const beforeReselect = segments.get(id)?.count
  const beforeReselectEvents = Number(chatEvents.get(id)?.count)
  const reselected = await put({ ...other, routerLocked: true })
  assert.equal(reselected.statusCode, 200, reselected.body)
  assert.equal(reselected.json().routerLocked, true)
  assert.equal(segments.get(id)?.count, beforeReselect)
  assert.equal(chatEvents.get(id)?.count, beforeReselectEvents + 1)

  const invalid = await put({ ...route, routerLocked: 'false' })
  assert.equal(invalid.statusCode, 400, invalid.body)
  assert.equal(chatRow.get(id)?.selected_model, other.model)
  const explicitFalse = await put({ ...route, routerLocked: false })
  assert.equal(explicitFalse.statusCode, 200, explicitFalse.body)
  assert.equal(explicitFalse.json().routerLocked, false)
  assert.equal(chatRow.get(id)?.router_locked, 0)
})
