import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { createServer } from '../src/server/index.js'
import type { ChatSummary, HistoryMessage, Receipt } from '../src/shared/protocol.js'
import { fixture, scratch, until } from './helpers.mjs'

type WireLog = { pid: number; method?: string; id?: string | number; params?: { threadId?: string; input?: { text: string }[] }
  reply?: { decision: string }; previousAlive?: boolean; resume?: string | null; text?: string; signal?: string }
type Segment = { id: number; driver: string; native_id: string; writable: number }

async function setup(t: TestContext, options: { idleMinutes?: number; closeGate?: boolean; api?: string; apiContextTokens?: number } = {}) {
  const { directory, clean } = await scratch()
  const gate = join(directory, 'release-close')
  const codexLog = join(directory, 'codex.ndjson')
  const claudeLog = join(directory, 'claude.ndjson')
  const configPath = join(directory, 'test.toml')
  let server: Awaited<ReturnType<typeof createServer>> | undefined
  t.after(async () => {
    try {
      if (options.closeGate) await writeFile(gate, '')
      await server?.app.close()
    } finally { await clean() }
  })
  const toml = `
[profiles.default]
driver = "agy"

[profiles.codex]
driver = "codex"
env = { FAKE_CODEX_LOG = ${JSON.stringify(codexLog)}${options.closeGate ? `, FAKE_CODEX_CLOSE_GATE = ${JSON.stringify(gate)}` : ''} }

[profiles.claude]
driver = "claude"
env = { FAKE_CLAUDE_LOG = ${JSON.stringify(claudeLog)} }
${options.api ? `
[profiles.api]
driver = "openai-compat"
base_url = ${JSON.stringify(options.api)}
stream_usage = true

[profiles.api.models."fixture-api"]
context_tokens = ${options.apiContextTokens ?? 128}
` : ''}`
  await writeFile(configPath, toml)
  const config = loadConfig({ COCKPIT_AUTH_MODE: 'proxy', COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory, COCKPIT_AGY_BIN: fixture,
    COCKPIT_CODEX_BIN: resolve('tests/fixtures/fake-codex.mjs'),
    COCKPIT_CLAUDE_BIN: resolve('tests/fixtures/fake-claude.mjs'), COCKPIT_IDLE_MINUTES: String(options.idleMinutes ?? 5) })
  server = await createServer(config)
  async function restart() {
    await server!.app.close()
    server = undefined
    server = await createServer(config)
  }

  async function request<T>(url: string, method: 'GET' | 'POST' | 'PUT' = 'GET', payload?: object,
    expected = 200): Promise<T> {
    const response = await server!.app.inject({ url, method, payload, headers: { 'x-cockpit-user': 'local' } })
    assert.equal(response.statusCode, expected, `${method} ${url}: ${response.body}`)
    return response.json()
  }
  async function create(profileId: string, title = 'Fixture chat') {
    return (await request<ChatSummary>('/api/chats', 'POST', { profileId, title }, 201)).id
  }
  const route = (chat: string, action: string) => `/api/chats/${chat}/${action}`
  const messages = async (chat: string) => (await request<{ messages: HistoryMessage[] }>(route(chat, 'messages'))).messages
  const send = async (chat: string, text: string, clientMessageId = text) => {
    const receipt = await request<Receipt>(route(chat, 'messages'), 'POST', { text, clientMessageId }, 202)
    assert.equal(receipt.status, 'queued')
    assert.equal(receipt.nativeId, null)
    assert.equal(receipt.outcome, 'pending')
    return receipt
  }
  async function waitForReceipt(chat: string, ticket: string, outcome: Receipt['outcome']) {
    return until(async () => (await messages(chat)).find(row => row.receipt?.ticket === ticket &&
      row.receipt.outcome === outcome && row.receipt.status === 'delivered')?.receipt)
  }
  const summaries = () => request<ChatSummary[]>('/api/chats')
  const summary = async (chat: string) => (await summaries()).find(row => row.id === chat)!
  const segments = (chat: string) => server!.db.prepare('SELECT id,driver,native_id,writable FROM session_segments WHERE chat_id=? ORDER BY id')
    .all(chat).map(row => ({ ...row }) as Segment)
  const events = (chat: string, type: string) => server!.db.prepare('SELECT payload FROM events WHERE chat_id=? AND type=? ORDER BY seq')
    .all(chat, type).map(row => JSON.parse(String(row.payload)))
  const log = async (file: string) => (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as WireLog)
  return { db: server.db, restart, request, create, send, waitForReceipt, messages, route, summaries, summary, segments, events, gate,
    codex: () => log(codexLog), claude: () => log(claudeLog) }
}

async function childPids() {
  const pids = await readFile(`/proc/self/task/${process.pid}/children`, 'utf8')
  return pids.trim() ? pids.trim().split(/\s+/).map(Number) : []
}

test('Codex app-server starts a thread, manages native goals, replies to approval and interrupts the right turn', async t => {
  const s = await setup(t)
  const chat = await s.create('codex')
  const goal = s.route(chat, 'goal')
  assert.deepEqual(await s.request(goal, 'POST', { text: 'Synthetic goal' }),
    { text: 'Synthetic goal', status: 'active', updatedAt: 123000 })
  assert.deepEqual(await s.request(goal + '?refresh=1'), await s.request(goal))
  const nativeId = s.segments(chat)[0].native_id
  assert.match(nativeId, /^thread-/)

  const approval = await s.send(chat, 'approval')
  const pending = await until(async () => (await s.summary(chat)).approvals?.[0])
  assert.equal(pending.action, 'fixture-action')
  const accepted = await s.waitForReceipt(chat, approval.ticket, 'pending')
  assert.equal(accepted.receiptKind, 'native')
  assert.match(accepted.nativeId!, /^turn-/)
  assert.deepEqual(await s.request(s.route(chat, 'approval'), 'POST', { requestId: pending.requestId, decision: 'allow' }),
    { answered: true })
  await s.waitForReceipt(chat, approval.ticket, 'completed')
  assert.deepEqual((await s.summary(chat)).approvals, [])
  assert.deepEqual(s.events(chat, 'approval'), [[pending], []])
  assert.deepEqual(await s.request(goal + '/clear', 'POST'), null)
  assert.deepEqual(await s.request(goal + '?refresh=1'), null)

  const stopped = await s.send(chat, 'interrupt')
  const stopping = await s.waitForReceipt(chat, stopped.ticket, 'pending')
  await s.request(s.route(chat, 'stop'), 'POST', { ticket: approval.ticket }, 409)
  assert.deepEqual(await s.request(s.route(chat, 'stop'), 'POST', { ticket: stopped.ticket }), { stopped: true, ticket: stopped.ticket })
  await s.waitForReceipt(chat, stopped.ticket, 'interrupted')
  assert.equal((await s.summary(chat)).usage?.used, 42)
  const frames = await s.codex()
  assert.equal(frames.filter(frame => frame.method === 'thread/start').length, 1)
  assert.deepEqual(frames.filter(frame => frame.method?.startsWith('thread/goal/')).map(frame => frame.method),
    ['thread/goal/get', 'thread/goal/set', 'thread/goal/get', 'thread/goal/clear', 'thread/goal/get'])
  assert.deepEqual(frames.find(frame => frame.id === 'approval-' + accepted.nativeId)?.reply, { decision: 'accept' })
  assert.deepEqual(frames.filter(frame => frame.method === 'turn/interrupt').map(frame => frame.params),
    [{ threadId: nativeId, turnId: stopping.nativeId }])
})

test('Claude stream-json delivers deltas and usage, resumes across processes and cancels with SIGINT', async t => {
  const s = await setup(t)
  const chat = await s.create('claude')
  const first = await s.send(chat, 'first')
  await s.waitForReceipt(chat, first.ticket, 'completed')
  // The queue may coalesce adjacent deltas when the event loop is busy.
  assert.equal(s.events(chat, 'delta').map(event => event.text).join(''), 'Claude: first')
  assert.equal((await s.messages(chat)).find(row => row.role === 'assistant')?.text, 'Claude: first')
  const usage = (await s.summary(chat)).usage
  assert.equal(usage?.used, 25)
  assert.equal(usage?.limit, 4096)
  assert.equal(s.segments(chat)[0].native_id, 'fixture-claude-session')
  assert.deepEqual(await childPids(), [])

  const second = await s.send(chat, 'interrupt')
  await s.waitForReceipt(chat, second.ticket, 'pending')
  await s.request(s.route(chat, 'stop'), 'POST', { ticket: second.ticket })
  await s.waitForReceipt(chat, second.ticket, 'interrupted')
  const [start, resume, signal] = await s.claude()
  assert.deepEqual([start.resume, resume.resume, signal.signal], [null, 'fixture-claude-session', 'SIGINT'])
  assert.notEqual(start.pid, resume.pid)
  assert.equal(resume.pid, signal.pid)
  assert.deepEqual(await childPids(), [])
})

test('OpenAI-compatible SSE streams and aborts HTTP, using only confirmed SQLite history within budget', async t => {
  type Prompt = { role: string; content: string }
  const requests: { url?: string; body: { model: string; stream: boolean; stream_options: object; messages: Prompt[] } }[] = []
  let finishStream: (() => void) | undefined
  let aborted = false
  const api = createHttpServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8').on('data', chunk => { raw += chunk }).on('end', () => {
      const body = JSON.parse(raw)
      requests.push({ url: request.url, body })
      const prompt = body.messages.at(-1).content
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      const chunk = (choices: object[], usage?: object) =>
        'data: ' + JSON.stringify({ id: 'fixture-sse-' + requests.length, model: 'fixture-api', choices, usage }) + '\r\n\r\n'
      const first = Buffer.from(chunk([{ index: 0, delta: { content: 'Поток: ' } }]))
      const split = first.indexOf(Buffer.from('П')) + 1
      response.write(first.subarray(0, split))
      const remainder = setTimeout(() => { response.write(first.subarray(split)) }, 10)
      const finish = () => {
        response.write(chunk([{ index: 0, delta: { content: prompt }, finish_reason: 'stop' }]))
        response.end(chunk([], { total_tokens: 31 }) + 'data: [DONE]\r\n\r\n')
      }
      if (prompt === 'control') finishStream = finish
      else if (prompt === 'cancel') response.on('close', () => { aborted = !response.writableEnded })
      else setTimeout(finish, 30)
      response.on('close', () => clearTimeout(remainder))
    })
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    const closed = once(api, 'close')
    api.close()
    api.closeAllConnections()
    await closed
  })
  await once(api, 'listening')
  const address = api.address()
  assert.ok(address && typeof address !== 'string')
  const s = await setup(t, { api: `http://127.0.0.1:${address.port}/v1/` })
  const chat = await s.create('api')
  for (const prompt of ['x'.repeat(75), 'recent']) {
    const receipt = await s.send(chat, prompt)
    await s.waitForReceipt(chat, receipt.ticket, 'completed')
  }

  const segment = s.segments(chat)[0]
  s.db.prepare("INSERT INTO messages(id,chat_id,segment_id,role,text,created_at) VALUES (?,?,?,'user',?,?)")
    .run('uncertain-msg', chat, segment.id, 'exclude uncertain', Date.now())
  s.db.prepare(`INSERT INTO queue_items(ticket,chat_id,author,client_id,message_id,input_hash,status,finished_at)
    VALUES ('uncertain-ticket',?,'local','uncertain','uncertain-msg','fixture','uncertain',?)`).run(chat, Date.now())

  const control = await s.send(chat, 'control')
  const accepted = await s.waitForReceipt(chat, control.ticket, 'pending')
  assert.equal(accepted.nativeId, 'fixture-sse-3')
  await until(() => s.events(chat, 'delta').some(event => event.ticket === control.ticket && event.text === 'Поток: '))
  assert.deepEqual(requests[2], { url: '/v1/chat/completions', body: { model: 'fixture-api', stream: true,
    stream_options: { include_usage: true }, messages: [
      { role: 'user', content: 'recent' }, { role: 'assistant', content: 'Поток: recent' },
      { role: 'user', content: 'control' }
    ] } })
  finishStream!()
  await s.waitForReceipt(chat, control.ticket, 'completed')
  assert.equal((await s.summary(chat)).usage?.used, 31)
  assert.equal((await s.summary(chat)).usage?.limit, 128)
  assert.ok((await s.messages(chat)).some(row => row.text === 'Поток: control'))

  const cancel = await s.send(chat, 'cancel')
  await s.waitForReceipt(chat, cancel.ticket, 'pending')
  await s.request(s.route(chat, 'stop'), 'POST', { ticket: cancel.ticket })
  await s.waitForReceipt(chat, cancel.ticket, 'interrupted')
  await until(() => aborted)
  assert.equal(requests.length, 4)
})

test('OpenAI-compatible requests retain carried history after acceptance and fit the model budget', async t => {
  const requests: { role: string; content: string }[][] = []
  const api = createHttpServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    requests.push(JSON.parse(raw).messages)
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end('data: {"id":"fixture","choices":[{"index":0,"delta":{"content":"An API answer"}}]}\n\ndata: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  t.after(() => {
    const closed = once(api, 'close')
    api.close()
    api.closeAllConnections()
    return closed
  })
  await once(api, 'listening')
  const address = api.address()
  assert.ok(address && typeof address !== 'string')
  for (const limit of [128_000, 2048]) {
    const s = await setup(t, { api: `http://127.0.0.1:${address.port}/v1/`, apiContextTokens: limit })
    const chat = await s.create('codex')
    const original = 'History from Codex '.repeat(190)
    const before = await s.send(chat, original, 'before-switch')
    await s.waitForReceipt(chat, before.ticket, 'completed')
    await s.request(s.route(chat, 'profile'), 'PUT', { profileId: 'api' })
    requests.length = 0
    for (const prompt of ['First API turn', 'Second API turn']) {
      const turn = await s.send(chat, prompt)
      await s.waitForReceipt(chat, turn.ticket, 'completed')
    }
    assert.equal(requests.length, 2)
    for (const messages of requests) {
      const carriedPrompt = messages.at(-1)!.content
      assert.match(carriedPrompt, /история этого же чата/)
      assert.match(carriedPrompt, /assistant: Codex: History from Codex/)
      const size = messages.reduce((total, message) => total + Buffer.byteLength(message.content) + 8, 0)
      assert.ok(size <= limit - Math.floor(limit / 8))
      if (limit === 128_000) assert.ok(carriedPrompt.includes(original.trimEnd()))
    }
    assert.ok(requests[1].some(message => message.role === 'assistant' && message.content === 'An API answer'))
  }
})

test('12 chats release every CLI, and Codex resumes the same thread after sleep and server restart', async t => {
  const s = await setup(t, { idleMinutes: 0.04 })
  const chats = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    s.create(index < 6 ? 'codex' : 'default', 'Fixture chat ' + index)))
  const receipts = await Promise.all(chats.map(chat => s.send(chat, 'warm up')))
  await Promise.all(chats.map((chat, index) => s.waitForReceipt(chat, receipts[index].ticket, 'completed')))
  assert.ok((await s.summaries()).every(row => row.processState === 'warm'))
  const warmChildren = await childPids()
  assert.equal(warmChildren.length, 7)
  const first = s.segments(chats[0])[0]
  const before = await s.codex()
  assert.equal(before.filter(frame => frame.method === 'thread/start').length, 6)
  assert.equal(before.filter(frame => frame.method === 'initialize').length, 1)
  await until(async () => (await s.summaries()).every(row => row.sleeping))
  assert.deepEqual(await childPids(), [])
  const control = await s.send(chats[0], 'check after sleep')
  await s.waitForReceipt(chats[0], control.ticket, 'completed')
  assert.deepEqual(s.segments(chats[0]), [first])
  const wake = (await s.codex()).find(frame => frame.method === 'thread/resume')
  assert.equal(wake?.params?.threadId, first.native_id)
  assert.ok(!warmChildren.includes(wake!.pid))
  assert.ok((await s.messages(chats[0])).some(row => row.text === 'Codex: check after sleep'))

  const goal = s.route(chats[0], 'goal')
  const savedGoal = await s.request(goal, 'POST', { text: 'Goal survives restart' })
  await s.restart()
  assert.deepEqual(await childPids(), [])
  assert.deepEqual(await s.request(goal + '?refresh=1'), savedGoal)
  const restarted = await s.send(chats[0], 'check after restart')
  await s.waitForReceipt(chats[0], restarted.ticket, 'completed')
  assert.deepEqual(s.segments(chats[0]), [first])
  const resumed = (await s.codex()).filter(frame => frame.method === 'thread/resume')
  assert.deepEqual(resumed.map(frame => frame.params?.threadId), [first.native_id, first.native_id])
  assert.notEqual(resumed[0].pid, resumed[1].pid)
})

test('concurrent sends during closing are durable and reopen one process without overlap', async t => {
  const s = await setup(t, { idleMinutes: 0, closeGate: true })
  const chat = await s.create('codex')
  const initial = await s.send(chat, 'before sleep')
  await s.waitForReceipt(chat, initial.ticket, 'completed')
  const closing = await until(async () => (await s.codex()).find(frame => frame.method === 'thread/unsubscribe'))
  assert.equal((await s.summary(chat)).processState, 'closing')
  const queued = await Promise.all([s.send(chat, 'during close 1'), s.send(chat, 'during close 2')])
  const history = await s.messages(chat)
  for (const { ticket } of queued) assert.equal(history.find(row => row.receipt?.ticket === ticket)?.receipt?.status, 'queued')
  assert.deepEqual(await childPids(), [closing.pid])
  assert.equal((await s.codex()).filter(frame => frame.method === 'initialize').length, 1)
  await writeFile(s.gate, '')
  await Promise.all(queued.map(({ ticket }) => s.waitForReceipt(chat, ticket, 'completed')))
  const frames = await s.codex()
  const launches = frames.filter(frame => frame.method === 'initialize')
  assert.equal(launches.length, 2)
  assert.equal(launches[1].previousAlive, false)
  const resume = frames.filter(frame => frame.method === 'thread/resume')
  assert.equal(resume.length, 1)
  assert.equal(resume[0].params?.threadId, s.segments(chat)[0].native_id)
  const turns = frames.filter(frame => frame.method === 'turn/start')
  assert.deepEqual(turns.map(frame => frame.params?.input?.[0].text), ['before sleep', 'during close 1', 'during close 2'])
  assert.deepEqual(turns.map(frame => frame.pid), [launches[0].pid, launches[1].pid, launches[1].pid])
  await until(async () => (await s.summary(chat)).sleeping)
  assert.deepEqual(await childPids(), [])
})

test('switching from Codex to Claude creates a new writable segment and preserves old history', async t => {
  const s = await setup(t)
  const chat = await s.create('codex')
  const before = await s.send(chat, 'original')
  await s.waitForReceipt(chat, before.ticket, 'completed')
  const oldHistory = await s.messages(chat)
  const [oldSegment] = s.segments(chat)
  const changed = await s.request<ChatSummary>(s.route(chat, 'profile'), 'PUT', { profileId: 'claude', carryContext: true })
  assert.equal(changed.driver, 'claude')
  assert.equal(changed.usage, null)
  const after = await s.send(chat, 'after switch')
  await s.waitForReceipt(chat, after.ticket, 'completed')
  const [archived, current] = s.segments(chat)
  assert.deepEqual(archived, { ...oldSegment, writable: 0 })
  assert.equal(current.driver, 'claude')
  assert.equal(current.writable, 1)
  assert.notEqual(current.id, archived.id)
  assert.notEqual(current.native_id, archived.native_id)
  const history = await s.messages(chat)
  assert.deepEqual(history.slice(0, 2), oldHistory)
  assert.equal(history.at(-2)?.text, 'after switch')
  const [claude] = await s.claude()
  assert.equal(claude.resume, null)
  assert.match(claude.text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}.*user: original\n\n\d{4}-\d{2}-\d{2} \d{2}:\d{2}.*assistant: Codex: original\n\nТекущее сообщение:\nafter switch$/)
  const stored = s.db.prepare('SELECT segment_id FROM messages WHERE chat_id=? ORDER BY row_id').all(chat)
  assert.deepEqual(stored.map(row => row.segment_id), [archived.id, archived.id, current.id, current.id])
})

test('a native Codex compact command leaves carried history for the first text turn', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const before = await s.send(chat, 'Earlier discussion')
  await s.waitForReceipt(chat, before.ticket, 'completed')
  await s.request(s.route(chat, 'profile'), 'PUT', { profileId: 'codex' })

  const carrySent = () => s.db.prepare('SELECT carry_sent FROM session_segments WHERE chat_id=? AND writable=1')
    .get(chat)?.carry_sent
  const compact = await s.send(chat, '/compact')
  await s.waitForReceipt(chat, compact.ticket, 'completed')
  assert.equal(carrySent(), 0)

  const after = await s.send(chat, 'Continue after compact')
  await s.waitForReceipt(chat, after.ticket, 'completed')
  const turn = (await s.codex()).find(frame => frame.method === 'turn/start')
  assert.match(turn?.params?.input?.[0].text ?? '', /user: Earlier discussion/)
  assert.equal(carrySent(), 1)
})

test('Wave 2: restarting an active chat resumes its thread in a new process and keeps queued work', async t => {
  const s = await setup(t)
  const chat = await s.create('codex')
  const active = await s.send(chat, 'interrupt')
  await until(async () => (await s.messages(chat)).find(row => row.receipt?.ticket === active.ticket &&
    row.receipt.status === 'delivered'))
  const thread = s.segments(chat)[0].native_id
  const waiting = await s.send(chat, 'after restart')
  assert.deepEqual(await s.request(s.route(chat, 'restart'), 'POST'), { restarted: true })
  await s.waitForReceipt(chat, active.ticket, 'interrupted')
  await s.waitForReceipt(chat, waiting.ticket, 'completed')
  const log = await s.codex()
  const start = log.find(frame => frame.method === 'thread/start')!
  const resume = log.find(frame => frame.method === 'thread/resume')!
  assert.notEqual(start.pid, resume.pid)
  assert.equal(resume.params?.threadId, thread)
  assert.deepEqual(log.filter(frame => frame.method === 'turn/start').map(frame => frame.params?.input?.[0].text),
    ['interrupt', 'after restart'])
  assert.deepEqual(s.segments(chat).map(segment => segment.native_id), [thread])
})
