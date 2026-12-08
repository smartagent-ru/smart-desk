import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { prepareTtsText } from '../src/core/tts.js'
import { createServer } from '../src/server/index.js'
import { formatSpeechTime, splitTtsText, type TtsProviderInfo } from '../src/shared/tts.js'
import { openDb } from '../src/storage/db.js'
import { TtsStorage } from '../src/storage/tts.js'
import { fixture, scratch } from './helpers.mjs'

test('TTS prepares markdown, code, links and long paths for reading', () => {
  const draft = [
    '# Отчёт', '> **Всё** __готово__. `test`', '',
    '```ts', 'const repeated = 1234;'.repeat(30), '```', '',
    'См. [инструкцию](https://example.test/a_(b)) и https://example.test/raw.',
    'Файл /workspace/project/reports/fixtures/sample.txt'
  ].join('\n')
  assert.equal(prepareTtsText(draft), 'Отчёт Всё готово. test блок кода. См. инструкцию и ссылка. Файл sample.txt')
  assert.equal(prepareTtsText('Начало\n```js\nнезакрытый код'), 'Начало блок кода.')
  const text = 'а'.repeat(2499) + '😀 конец'
  const chunks = splitTtsText(text)
  assert.equal(chunks.length, 2)
  assert.ok(chunks.every(part => part.length <= 2500))
  assert.equal(chunks.join(''), text)
})

test('TTS cleans IPs, service headers, UUIDs and formats Moscow speech time', () => {
  const cleaned = prepareTtsText([
    '🤖 Служба «agy»',
    'Сервер 65.21.89.23 и ds-web работают (PID 12345, ticket: 842bb015-4617-4a25-911c-52dc995dac33, коммит e146e7f).',
    '↩️ Ответ отправляйте ровно в чат-отправитель: chat-send abc123'
  ].join('\n'))
  assert.ok(cleaned.includes('сервер граберов'))
  assert.ok(cleaned.includes('боевой сервер сайта'))
  assert.ok(!cleaned.includes('65.21.89.23'))
  assert.ok(!cleaned.includes('12345'))
  assert.ok(!cleaned.includes('842bb015'))
  assert.ok(!cleaned.includes('e146e7f'))
  assert.ok(!cleaned.includes('chat-send'))
  // 2026-12-07T15:24:00Z = 18:24 MSK
  assert.equal(formatSpeechTime(Date.parse('2026-12-07T15:24:00Z')), 'Сообщение в восемнадцать часов двадцать четыре минуты.')
})

test('SQLite migration and provider CRUD survive reopening a database', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  let db = openDb(directory)
  let providers = new TtsStorage(db)
  const one = providers.create({ name: 'First fixture', kind: 'elevenlabs', apiKey: 'fixture-one', default: true })
  const two = providers.create({ name: 'Second fixture', kind: 'openai-compat', apiKey: 'fixture-two', default: true })
  assert.equal(providers.get(one.id)?.default, false)
  assert.equal(providers.get(two.id)?.speed, 1)
  db.close()
  db = openDb(directory)
  t.after(() => db.close())
  providers = new TtsStorage(db)
  assert.equal(providers.list().length, 2)
  const patched = providers.update(two.id, { name: 'Second updated', voice: 'alloy', apiKey: null, speed: 1.25 })
  assert.equal(patched?.name, 'Second updated')
  assert.equal(patched?.apiKey, null)
  assert.equal(patched?.speed, 1.25)
  assert.equal(providers.delete(one.id), true)
  assert.equal(providers.get(one.id), undefined)
})

test('TTS API hides keys, restricts edits to administrators and synthesizes for viewers', async t => {
  const { directory, clean } = await scratch()
  const requests: { path?: string; method?: string; key?: string | string[]; bearer?: string; body: unknown }[] = []
  const mp3 = Buffer.from([0x49, 0x44, 0x33, 0, 0xff])
  const mock = createHttpServer(async (request, reply) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(part)
    const key = request.headers['xi-api-key']
    requests.push({ path: request.url, method: request.method, key, bearer: request.headers.authorization,
      body: JSON.parse(Buffer.concat(parts).toString()) })
    if (key === 'fixture-network-error') request.socket.destroy()
    else if (key === 'fixture-rate-limited') reply.writeHead(429).end('synthetic quota limit')
    else if (key === 'fixture-second' || request.headers.authorization === 'Bearer fixture-openai') {
      reply.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(mp3)
    } else reply.writeHead(401).end('synthetic upstream auth failure')
  })
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(async () => { mock.close(); mock.closeAllConnections(); await clean() })
  const address = mock.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  const firstKey = join(directory, 'first.key')
  const secondKey = join(directory, 'second.key')
  const brokenKey = join(directory, 'broken.key')
  const configPath = join(directory, 'fixture.toml')
  await writeFile(firstKey, 'fixture-rate-limited\n')
  await writeFile(secondKey, 'fixture-second\n')
  await writeFile(brokenKey, 'fixture-network-error\n')
  await writeFile(configPath, `
[[tts.providers]]
id = "eleven"
name = "Eleven fixture"
kind = "elevenlabs"
base_url = "${baseUrl}"
api_key_files = ${JSON.stringify([brokenKey, firstKey, join(directory, 'missing.key'), secondKey])}
voice = "fixture/voice"
default = true

[[tts.providers]]
id = "openai-env"
name = "OpenAI environment"
kind = "openai-compat"
base_url = "${baseUrl}"
api_key_env = "FIXTURE_TTS_KEY"

[[tts.providers]]
id = "browser"
name = "Browser fixture"
kind = "browser"
`)
  const { app } = await createServer(loadConfig({ COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy', COCKPIT_AGY_BIN: fixture, FIXTURE_TTS_KEY: 'fixture-openai' }))
  t.after(() => app.close())
  const admin = { 'x-cockpit-user': 'operator' }
  const viewer = { 'x-cockpit-user': 'fixture-reader' }
  const providers = '/api/tts/providers'
  const speak = '/api/tts/speak'
  const account = await app.inject({ method: 'POST', url: '/api/users', headers: admin,
    payload: { username: viewer['x-cockpit-user'], displayName: 'Fixture Reader', password: 'synthetic reader password',
      role: 'viewer', allowedChats: [] } })
  assert.equal(account.statusCode, 201)
  assert.equal((await app.inject({ url: providers })).statusCode, 401)
  assert.equal((await app.inject({ method: 'POST', url: speak, payload: { text: 'Тест' } })).statusCode, 401)
  const data = { name: 'Manual fixture', kind: 'openai-compat', baseUrl, model: 'fixture-tts', voice: 'fixture',
    apiKey: 'fixture-openai' }
  assert.equal((await app.inject({ method: 'POST', url: providers, headers: viewer, payload: data })).statusCode, 403)
  const created = await app.inject({ method: 'POST', url: providers, headers: admin, payload: data })
  assert.equal(created.statusCode, 201, created.body)
  const manual = created.json<TtsProviderInfo>()
  assert.equal(manual.fromConfig, false)
  assert.equal(manual.hasKey, true)
  assert.doesNotMatch(created.body, /apiKey|fixture-openai/)
  const list = await app.inject({ url: providers, headers: viewer })
  assert.equal(list.statusCode, 200, list.body)
  assert.doesNotMatch(list.body, /apiKey|first\.key|second\.key|fixture-openai|fixture-rate-limited|fixture-second/)
  assert.deepEqual(list.json<TtsProviderInfo[]>().map(provider => [provider.id, provider.fromConfig, provider.hasKey]),
    [[manual.id, false, true], ['eleven', true, true], ['openai-env', true, true], ['browser', true, false]])

  const manualUrl = providers + '/' + manual.id
  assert.equal((await app.inject({ method: 'PATCH', url: manualUrl, headers: viewer, payload: { voice: 'fixture-2' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'DELETE', url: manualUrl, headers: viewer })).statusCode, 403)
  assert.equal((await app.inject({ method: 'PATCH', url: providers + '/eleven', headers: admin, payload: { voice: 'x' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'DELETE', url: providers + '/eleven', headers: admin })).statusCode, 403)
  const updated = await app.inject({ method: 'PATCH', url: manualUrl, headers: admin, payload: { voice: 'fixture-2', speed: 1.25 } })
  assert.equal(updated.statusCode, 200)
  assert.equal(updated.json<TtsProviderInfo>().hasKey, true)
  assert.doesNotMatch(updated.body, /apiKey|fixture-openai/)

  async function audio(payload: object) {
    const response = await app.inject({ method: 'POST', url: speak, headers: viewer, payload })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.headers['content-type'], 'audio/mpeg')
    assert.deepEqual(response.rawPayload, mp3)
  }
  const addressOfApp = await app.listen({ host: '127.0.0.1', port: 0 })
  const overHttp = await fetch(addressOfApp + speak, { method: 'POST',
    headers: { ...viewer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '**Проверка** ElevenLabs' }) })
  assert.equal(overHttp.status, 200)
  assert.equal(overHttp.headers.get('content-type'), 'audio/mpeg')
  assert.deepEqual(Buffer.from(await overHttp.arrayBuffer()), mp3)
  await audio({ text: 'Проверка OpenAI', providerId: manual.id })
  await audio({ text: 'Другой голос', providerId: 'openai-env', speed: 1.5, voice: 'nova' })
  assert.equal(requests.length, 5)
  assert.ok(requests.every(request => request.method === 'POST'))
  const [disconnected, limited, eleven, manualSpeech, envSpeech] = requests
  assert.deepEqual([disconnected.key, limited.key, eleven.key], ['fixture-network-error', 'fixture-rate-limited', 'fixture-second'])
  assert.equal(requests[0].path, '/v1/text-to-speech/fixture%2Fvoice?output_format=mp3_44100_128')
  assert.deepEqual(eleven.body, { text: 'Проверка ElevenLabs', model_id: 'eleven_flash_v2_5' })
  assert.equal(manualSpeech.path, '/v1/audio/speech')
  assert.equal(manualSpeech.bearer, 'Bearer fixture-openai')
  assert.deepEqual(manualSpeech.body, { model: 'fixture-tts', voice: 'fixture-2', input: 'Проверка OpenAI',
    speed: 1.25, response_format: 'mp3' })
  assert.equal(envSpeech.bearer, 'Bearer fixture-openai')
  assert.deepEqual(envSpeech.body, { model: 'tts-1', voice: 'nova', input: 'Другой голос', speed: 1.5, response_format: 'mp3' })
  const browser = await app.inject({ method: 'POST', url: speak, headers: viewer, payload: { text: '# Локально', providerId: 'browser' } })
  assert.deepEqual(browser.json(), { kind: 'browser', text: 'Локально', speed: 1 })
  assert.equal(requests.length, 5)
  const removed = await app.inject({ method: 'DELETE', url: manualUrl, headers: admin })
  assert.equal(removed.statusCode, 200)
  assert.equal((await app.inject({ url: providers, headers: viewer })).json<TtsProviderInfo[]>().length, 3)
})

test('TTS synthesizes audio via local Silero provider', async t => {
  const { directory, clean } = await scratch()
  const requests: { path?: string; method?: string; body: unknown }[] = []
  const wav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')
  const mock = createHttpServer(async (request, reply) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(part)
    requests.push({ path: request.url, method: request.method, body: JSON.parse(Buffer.concat(parts).toString()) })
    reply.writeHead(200, { 'Content-Type': 'audio/wav' }).end(wav)
  })
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(async () => { mock.close(); mock.closeAllConnections(); await clean() })
  const address = mock.address() as { port: number }
  const configPath = join(directory, 'silero.toml')
  await writeFile(configPath, `
[[tts.providers]]
id = "silero-local"
name = "Silero"
kind = "silero"
base_url = "http://127.0.0.1:${address.port}/"
default = true
`)
  const { app } = await createServer(loadConfig({ COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy', COCKPIT_AGY_BIN: fixture }))
  t.after(() => app.close())
  const admin = { 'x-cockpit-user': 'operator' }
  const resDefault = await app.inject({ method: 'POST', url: '/api/tts/speak', headers: admin,
    payload: { text: 'Привет Silero' } })
  assert.equal(resDefault.statusCode, 200, resDefault.body)
  assert.equal(resDefault.headers['content-type'], 'audio/wav')
  assert.deepEqual(resDefault.rawPayload, wav)
  const resCustom = await app.inject({ method: 'POST', url: '/api/tts/speak', headers: admin,
    payload: { text: 'Другой голос', providerId: 'silero-local', voice: 'aidar', speed: 1.25 } })
  assert.equal(resCustom.statusCode, 200, resCustom.body)
  assert.equal(resCustom.headers['content-type'], 'audio/wav')
  assert.deepEqual(resCustom.rawPayload, wav)
  assert.deepEqual(requests, [
    { path: '/tts', method: 'POST', body: { text: 'Привет Silero', speaker: 'xenia', speed: 1 } },
    { path: '/tts', method: 'POST', body: { text: 'Другой голос', speaker: 'aidar', speed: 1.25 } }
  ])
})
