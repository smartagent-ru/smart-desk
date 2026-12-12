import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { CURRENT_MESSAGE_HEADER } from '../src/drivers/transport.js'
import { createServer } from '../src/server/index.js'
import type { ChatSummary, HistoryMessage, Receipt } from '../src/shared/protocol.js'
import { fixture, scratch, until } from './helpers.mjs'

type Driver = 'agy' | 'claude' | 'codex'
type Profile = 'default' | 'deepinfra' | 'codex'
type Segment = { id: number; profile_id: Profile; driver: Driver; writable: number; carry_sent: number }
type WireFrame = {
  content?: string
  text?: string
  method?: string
  params?: { input: { text: string }[] }
}
const carryDate = /\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?![:\d])/

async function setup(t: TestContext) {
  const { directory, clean } = await scratch()
  const configPath = join(directory, 'test.toml')
  const logs = { agy: join(directory, 'agy.ndjson'), claude: join(directory, 'claude.ndjson'), codex: join(directory, 'codex.ndjson') }
  const env = {
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AGY_BIN: fixture,
    COCKPIT_CLAUDE_BIN: resolve('tests/fixtures/fake-claude.mjs'),
    COCKPIT_CODEX_BIN: resolve('tests/fixtures/fake-codex.mjs')
  }
  let server: Awaited<ReturnType<typeof createServer>> | undefined
  t.after(async () => {
    try { await server?.app.close() } finally { await clean() }
  })

  async function open(defaultDriver: 'agy' | 'claude') {
    const workingDir = JSON.stringify(directory)
    await writeFile(configPath, `
[profiles.default]
driver = "${defaultDriver}"
cwd = ${workingDir}
env = { HOME = ${workingDir}, FAKE_STATE = ${JSON.stringify(logs.agy)}, FAKE_CLAUDE_LOG = ${JSON.stringify(logs.claude)} }

[profiles.deepinfra]
driver = "claude"
model = "deepinfra-deepseek-flash"
cwd = ${workingDir}
env = { HOME = ${workingDir}, FAKE_CLAUDE_LOG = ${JSON.stringify(logs.claude)} }

[profiles.codex]
driver = "codex"
cwd = ${workingDir}
env = { HOME = ${workingDir}, FAKE_CODEX_LOG = ${JSON.stringify(logs.codex)} }
`)
    server = await createServer(loadConfig(env))
  }
  await open('agy')

  async function request<T>(url: string, method: 'GET' | 'POST' | 'PUT', status: number, payload?: object): Promise<T> {
    const response = await server!.app.inject({ url, method, payload, headers: { 'x-cockpit-user': 'local' } })
    assert.equal(response.statusCode, status, `${method} ${url}: ${response.body}`)
    return response.json()
  }
  const route = (chat: string, action: string) => `/api/chats/${chat}/${action}`
  const messages = async (chat: string) =>
    (await request<{ messages: HistoryMessage[] }>(route(chat, 'messages'), 'GET', 200)).messages

  return {
    async create(profileId: Profile) {
      return (await request<ChatSummary>('/api/chats', 'POST', 201, { profileId, title: 'Carry fixture' })).id
    },
    async send(chat: string, text: string, options: { outcome?: Receipt['outcome'] } = {}) {
      const { ticket } = await request<Receipt>(route(chat, 'messages'), 'POST', 202, {
        text, clientMessageId: randomUUID()
      })
      const outcome = options.outcome ?? 'completed'
      return until(async () => (await messages(chat)).find(row => row.receipt?.ticket === ticket &&
        row.receipt.outcome === outcome && (outcome !== 'completed' || row.receipt.status === 'delivered')))
    },
    switchProfile: (chat: string, profileId: Profile) =>
      request<ChatSummary>(route(chat, 'profile'), 'PUT', 200, { profileId, carryContext: true }),
    segments: (chat: string) => server!.db.prepare(
      'SELECT id,profile_id,driver,writable,carry_sent FROM session_segments WHERE chat_id=? ORDER BY id'
    ).all(chat).map(row => ({ ...row }) as Segment),
    seedImportedMessages(chat: string, messages: string[], senderKind = 'human', started = Date.UTC(2026, 11, 12, 12)) {
      const insert = server!.db.prepare("INSERT INTO messages(id,chat_id,role,text,created_at,sender_kind) VALUES (?,?,'user',?,?,?)")
      messages.forEach((text, index) => insert.run(randomUUID(), chat, text, started + index * 60_000, senderKind))
    },
    messages,
    async inputs(driver: Driver) {
      const wire = await readFile(logs[driver], 'utf8')
      const frames = wire.trim().split('\n').map(line => JSON.parse(line) as WireFrame)
      return frames.flatMap(frame => {
        const text = driver === 'agy' ? frame.content : driver === 'claude' ? frame.text
          : frame.method === 'turn/start' ? frame.params?.input[0]?.text : undefined
        return text === undefined ? [] : [text]
      })
    },
    async reopenWithClaudeDefault() {
      await server!.app.close()
      server = undefined
      await open('claude')
    }
  }
}

function assertDatedExchange(prompt: string, message: string, answer: string) {
  const lines = prompt.split('\n')
  const user = lines.findIndex(line => carryDate.test(line) && line.endsWith(`user: ${message}`))
  const assistant = lines.findIndex(line => carryDate.test(line) && line.endsWith(`assistant: ${answer}`))
  assert.ok(user >= 0, 'carry contains a dated user message')
  assert.ok(assistant > user, 'carry contains a dated assistant reply after the user message')
}

for (const [source, target, targetDriver, answerPrefix] of [
  ['default', 'deepinfra', 'claude', 'Ответ:'],
  ['deepinfra', 'default', 'agy', 'Claude:'],
  ['default', 'codex', 'codex', 'Ответ:']
] as const) {
  test(`carries the transcript from ${source} to ${target} exactly once`, async t => {
    const s = await setup(t)
    const chat = await s.create(source)
    const original = 'Original user request'
    await s.send(chat, original)
    const [oldSegment] = s.segments(chat)
    const updated = await s.switchProfile(chat, target)
    assert.equal(updated.profileId, target)
    assert.equal(updated.driver, targetDriver)

    const [archived, pending] = s.segments(chat)
    assert.deepEqual(archived, { ...oldSegment, writable: 0 })
    assert.equal(pending.writable, 1)
    assert.equal(pending.carry_sent, 0)

    await s.send(chat, 'First request after switch')
    assert.equal(s.segments(chat)[1].carry_sent, 1)
    await s.send(chat, 'Second request after switch')

    const inputs = await s.inputs(targetDriver)
    assert.equal(inputs.length, 2)
    const [first, second] = inputs
    assertDatedExchange(first, original, `${answerPrefix} ${original}`)
    assert.ok(first.endsWith(`\n\n${CURRENT_MESSAGE_HEADER}First request after switch`))
    assert.equal(second, 'Second request after switch')
    assert.deepEqual(s.segments(chat), [archived, { ...pending, carry_sent: 1 }])
    assert.deepEqual((await s.messages(chat)).filter(row => row.role === 'user').map(row => row.text),
      [original, 'First request after switch', 'Second request after switch'])
  })
}

test('carries more than 10 KiB of dated history through the mocked CLI', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const exchanges = ['a', 'b', 'c'].map((letter, index) => ({
    title: `Large transcript message ${index + 1}`, body: letter.repeat(4 * 1024)
  }))
  for (const { title, body } of exchanges) await s.send(chat, `${title}\n${body}`)
  await s.switchProfile(chat, 'deepinfra')
  await s.send(chat, 'Continue the large transcript')

  const [prompt] = await s.inputs('claude')
  let previous = -1
  for (const { title, body } of exchanges) {
    assert.ok(prompt.includes(body), `${title} reaches the target CLI in full`)
    assertDatedExchange(prompt, title, `Ответ: ${title}`)
    const position = prompt.indexOf(title)
    assert.ok(position > previous, 'history is chronological')
    previous = position
  }
})

test('carries Moscow timestamps across the October 2014 offset change', async t => {
  const s = await setup(t)
  const chat = await s.create('codex')
  s.seedImportedMessages(chat, ['Before the offset change', 'After the offset change'], 'human', Date.UTC(2014, 9, 25, 21, 59))
  await s.send(chat, 'Continue from the imported dates')
  const [prompt] = await s.inputs('codex')
  assert.match(prompt, /2014-10-26 01:59 \(МСК\) user: Before the offset change\n\n2014-10-26 01:00 \(МСК\) user: After the offset change/)
})

test('all CLI transports carry a multibyte transcript beyond the per-argument size limit', async t => {
  const messages = Array.from({ length: 12 }, (_, index) => `Imported message ${index}\n${'漢'.repeat(4000)}`)
  for (const [profile, driver] of [['default', 'agy'], ['deepinfra', 'claude'], ['codex', 'codex']] as const) {
    await t.test(driver, async t => {
      const s = await setup(t)
      const chat = await s.create(profile)
      s.seedImportedMessages(chat, messages)
      await s.send(chat, 'Continue from imported history')

      const [prompt] = await s.inputs(driver)
      assert.ok(Buffer.byteLength(prompt) > 128 * 1024)
      assert.ok(prompt.includes(`2026-12-12 15:00 (МСК) user: ${messages[0]}`))
      assert.ok(prompt.includes(messages.at(-1)!))
      assert.ok(prompt.endsWith(`\n\n${CURRENT_MESSAGE_HEADER}Continue from imported history`))
    })
  }
})

test('carries unanswered user messages after failed turns', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const accepted = 'silent-crash unanswered user request'
  const uncertain = 'ambiguous unanswered user request'
  const failed = await s.send(chat, accepted, { outcome: 'failed' })
  assert.equal(failed.receipt?.status, 'delivered')
  const interrupted = await s.send(chat, uncertain, { outcome: 'interrupted' })
  assert.equal(interrupted.receipt?.status, 'uncertain')
  assert.ok((await s.messages(chat)).every(row => row.role !== 'assistant' || !row.text.trim()))

  await s.switchProfile(chat, 'deepinfra')
  await s.send(chat, 'Continue after the failed turn')

  const [prompt] = await s.inputs('claude')
  const lines = prompt.split('\n')
  for (const text of [accepted, uncertain]) {
    assert.ok(lines.some(line => carryDate.test(line) && line.endsWith(`user: ${text}`)), `carry retains ${text}`)
  }
  assert.ok(prompt.endsWith(`\n\n${CURRENT_MESSAGE_HEADER}Continue after the failed turn`))
})

test('recent service traffic cannot displace the human exchange in carry', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const human = 'Decision from the human'
  await s.send(chat, human)
  const start = Date.now()
  for (let index = 0; index < 60; index++) {
    for (const [prefix, kind] of [['Service', 'service'], ['Watcher', 'script'], ['🤖 Служба', 'human']]) {
      s.seedImportedMessages(chat, [`${prefix} report ${index}\n${'metric=healthy '.repeat(100)}`], kind, start)
    }
  }
  await s.switchProfile(chat, 'deepinfra')
  await s.send(chat, 'Continue with the decision')

  const [prompt] = await s.inputs('claude')
  assertDatedExchange(prompt, human, `Ответ: ${human}`)
  for (const prefix of ['Service', 'Watcher', '🤖 Служба']) assert.ok(prompt.includes(`user: ${prefix} report`))
  assert.ok(prompt.split('\n').filter(line => line.startsWith('metric=')).every(line => line.length <= 700))
  assert.ok((prompt.match(/metric=healthy /g)?.length ?? 0) < 1024, 'carry bounds the aggregate service payload')
})

test('carries history when the configured driver changes and enqueue creates a segment', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const original = 'Request before the configuration change'
  await s.send(chat, original)
  const [oldSegment] = s.segments(chat)

  await s.reopenWithClaudeDefault()
  assert.deepEqual(s.segments(chat), [oldSegment])
  const next = 'Request after the configuration change'
  await s.send(chat, next)

  const [archived, current] = s.segments(chat)
  assert.deepEqual(archived, { ...oldSegment, writable: 0 })
  assert.equal(current.profile_id, 'default')
  assert.equal(current.driver, 'claude')
  assert.equal(current.writable, 1)
  assert.equal(current.carry_sent, 1)
  const [prompt] = await s.inputs('claude')
  assertDatedExchange(prompt, original, `Ответ: ${original}`)
  assert.ok(prompt.endsWith(`\n\n${CURRENT_MESSAGE_HEADER}${next}`))
  assert.equal(prompt.indexOf(next), prompt.lastIndexOf(next))
})
