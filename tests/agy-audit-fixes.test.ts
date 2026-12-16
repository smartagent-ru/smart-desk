import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig, type Profile } from '../src/core/config.js'
import {
  AGY_ENV_SYNC_TTL_MS,
  AgyDriver,
  resetAgyEnvSyncCache,
  triggerAgyEnvSync
} from '../src/drivers/agy.js'
import { cliEnv, DEFAULT_GH_CONFIG_DIR } from '../src/drivers/transport.js'
import type { DriverEvent } from '../src/drivers/types.js'
import { createServer } from '../src/server/index.js'
import type { ChatSummary, Goal, HistoryMessage, Receipt } from '../src/shared/protocol.js'
import { fixture, scratch, until } from './helpers.mjs'

type WireLog = {
  method?: string
  params?: { threadId?: string; objective?: string; status?: string; input?: { text: string }[] }
}

function makeAgyProfile(cwd: string, env: Record<string, string> = {}): Profile {
  return {
    id: 'agy-audit-test',
    label: 'AGY Audit Test',
    driver: 'agy',
    models: [{ id: 'fixture-model' }],
    cwd,
    model: 'fixture-model',
    env,
    args: []
  }
}

async function runSingleAgyTurn(driver: AgyDriver, profile: Profile, text: string) {
  const session = await driver.open({ chatId: 'chat-audit-test', profile, cwd: profile.cwd, generation: 1 })
  try {
    const turnDone = (async () => {
      for await (const event of session.events) {
        if (event.type === 'turnEnd') return event
      }
      throw new Error('session stream ended without turnEnd')
    })()
    await session.send({
      id: `turn-${Date.now()}`,
      text,
      attachments: [],
      quote: null,
      goal: undefined,
      context: undefined
    })
    const end = await turnDone as Extract<DriverEvent, { type: 'turnEnd' }>
    assert.equal(end.outcome, 'completed')
  } finally {
    await session.close()
  }
}

function setTempEnv(t: TestContext, key: string, value: string | undefined) {
  const prev = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
  t.after(() => {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  })
}

test('active /goal is preserved across profile switches (agy -> codex -> deepinfra -> agy2)', async t => {
  const { directory, clean } = await scratch()
  const codexLog = join(directory, 'codex.ndjson')
  const agy2State = join(directory, 'agy2.ndjson')
  const configPath = join(directory, 'test.toml')
  const deepinfraRequests: { messages: { role: string; content: string }[] }[] = []

  const httpServer = createHttpServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      deepinfraRequests.push(JSON.parse(body))
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'DeepInfra answer' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  httpServer.listen(0, '127.0.0.1')
  await once(httpServer, 'listening')
  const { port } = httpServer.address() as { port: number }
  const apiUrl = `http://127.0.0.1:${port}/v1`

  let server: Awaited<ReturnType<typeof createServer>> | undefined
  t.after(async () => {
    try {
      await server?.app.close()
      httpServer.close()
    } finally {
      await clean()
    }
  })

  await writeFile(configPath, `
[profiles.agy]
driver = "agy"

[profiles.agy2]
driver = "agy"
env = { FAKE_STATE = ${JSON.stringify(agy2State)} }

[profiles.codex]
driver = "codex"
env = { FAKE_CODEX_LOG = ${JSON.stringify(codexLog)} }

[profiles.deepinfra]
driver = "openai-compat"
base_url = ${JSON.stringify(apiUrl)}
stream_usage = false

[profiles.deepinfra.models."fixture-di"]
context_tokens = 4096
`)

  const config = loadConfig({
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AGY_BIN: fixture,
    COCKPIT_CODEX_BIN: resolve('tests/fixtures/fake-codex.mjs'),
    COCKPIT_IDLE_MINUTES: '5'
  })
  server = await createServer(config)

  async function request<T>(url: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' = 'GET', payload?: object, expected = 200): Promise<T> {
    const response = await server!.app.inject({ url, method, payload, headers: { 'x-cockpit-user': 'local' } })
    assert.equal(response.statusCode, expected, `${method} ${url}: ${response.body}`)
    return response.json()
  }
  const route = (chat: string, action: string) => `/api/chats/${chat}/${action}`
  const messages = async (chat: string) => (await request<{ messages: HistoryMessage[] }>(route(chat, 'messages'))).messages
  const summary = async (chat: string) => (await request<ChatSummary[]>('/api/chats')).find(row => row.id === chat)!
  const waitDone = async (chat: string, ticket: string) =>
    until(async () => (await messages(chat)).find(row => row.receipt?.ticket === ticket && row.receipt.outcome === 'completed')?.receipt)

  const chat = (await request<ChatSummary>('/api/chats', 'POST', { profileId: 'agy', title: 'Goal carry test' }, 201)).id
  const goalText = 'Keep active goal across engines'
  const createdGoal = await request<Goal>(route(chat, 'goal'), 'POST', { text: goalText })
  assert.equal(createdGoal.status, 'active')
  assert.equal((await summary(chat)).activeGoal, true)

  // 1. Switch agy -> codex: goal remains in DB, reflected in API & summary, and synced to Codex native thread on turn
  await request(route(chat, 'profile'), 'PUT', { profileId: 'codex', carry: true })
  const goalAfterCodexSwitch = await request<Goal | null>(route(chat, 'goal'))
  assert.equal(goalAfterCodexSwitch?.text, goalText)
  assert.equal(goalAfterCodexSwitch?.status, 'active')
  assert.equal((await summary(chat)).activeGoal, true)

  const codexTurn = await request<Receipt>(route(chat, 'messages'), 'POST', { text: 'hello codex', clientMessageId: 'm-codex' }, 202)
  await waitDone(chat, codexTurn.ticket)
  const codexFrames = (await readFile(codexLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as WireLog)
  const goalSetFrame = codexFrames.find(frame => frame.method === 'thread/goal/set')
  assert.ok(goalSetFrame, 'expected codex to receive thread/goal/set with preserved goal')
  assert.equal(goalSetFrame.params?.objective, goalText)
  assert.equal(goalSetFrame.params?.status, 'active')
  assert.equal((await request<Goal | null>(route(chat, 'goal')))?.text, goalText)

  // 2. Switch codex -> deepinfra: goal remains in DB and is included in prompt sent to DeepInfra
  await request(route(chat, 'profile'), 'PUT', { profileId: 'deepinfra', carry: true })
  assert.equal((await request<Goal | null>(route(chat, 'goal')))?.text, goalText)
  assert.equal((await summary(chat)).activeGoal, true)

  const diTurn = await request<Receipt>(route(chat, 'messages'), 'POST', { text: 'hello deepinfra', clientMessageId: 'm-di' }, 202)
  await waitDone(chat, diTurn.ticket)
  assert.equal(deepinfraRequests.length, 1)
  const lastDiMessage = deepinfraRequests[0].messages.at(-1)?.content ?? ''
  assert.ok(lastDiMessage.includes(`Current goal for this conversation:\n${goalText}`),
    `expected deepinfra prompt to include goal, got: ${lastDiMessage}`)

  // 3. Switch deepinfra -> agy2: goal remains and is passed to new agy profile prompt
  await request(route(chat, 'profile'), 'PUT', { profileId: 'agy2', carry: true })
  const agy2Turn = await request<Receipt>(route(chat, 'messages'), 'POST', { text: 'hello agy2', clientMessageId: 'm-agy2' }, 202)
  await waitDone(chat, agy2Turn.ticket)
  const agy2Rows = (await readFile(agy2State, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { content: string })
  assert.ok(agy2Rows.some(row => row.content.includes(`Current goal for this conversation:\n${goalText}`)),
    'expected agy2 prompt to include preserved goal')
})

test('cliEnv forwards GH_CONFIG_DIR and falls back to /root/.config/gh when present', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)

  // Explicit profile.env.GH_CONFIG_DIR always wins
  setTempEnv(t, 'GH_CONFIG_DIR', '/tmp/from-process-env')
  const fromProfile = cliEnv(makeAgyProfile(directory, { HOME: '/var/lib/agy-accounts/m095', GH_CONFIG_DIR: '/tmp/from-profile' }))
  assert.equal(fromProfile.GH_CONFIG_DIR, '/tmp/from-profile')

  // process.env.GH_CONFIG_DIR is forwarded when profile.env does not override it
  const fromProcess = cliEnv(makeAgyProfile(directory, { HOME: '/var/lib/agy-accounts/m095' }))
  assert.equal(fromProcess.GH_CONFIG_DIR, '/tmp/from-process-env')

  // When unset in both, falls back to /root/.config/gh iff it exists on disk
  delete process.env.GH_CONFIG_DIR
  const fallback = cliEnv(makeAgyProfile(directory, { HOME: '/var/lib/agy-accounts/m095' }))
  if (existsSync(DEFAULT_GH_CONFIG_DIR)) {
    assert.equal(fallback.GH_CONFIG_DIR, DEFAULT_GH_CONFIG_DIR)
  } else {
    assert.equal(fallback.GH_CONFIG_DIR, undefined)
  }
})

test('AgyDriver invokes AGY_ENV_SYNC_PATH asynchronously with per-HOME cache and soft error handling', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  t.after(() => resetAgyEnvSyncCache())
  resetAgyEnvSyncCache()

  const syncLog = join(directory, 'sync.log')
  const syncScript = join(directory, 'fake_sync.py')
  await writeFile(syncScript, [
    'import sys',
    `with open(${JSON.stringify(syncLog)}, "a", encoding="utf-8") as fh:`,
    '    fh.write(" ".join(sys.argv[1:]) + "\\n")'
  ].join('\n'))

  setTempEnv(t, 'AGY_ENV_SYNC_PATH', syncScript)
  setTempEnv(t, 'AGY_PROXIES_PATH', join(directory, 'missing-proxies.json'))

  // Direct trigger + cache check
  const homeA = '/var/lib/agy-accounts/synth_a'
  const homeB = '/var/lib/agy-accounts/synth_b'
  const t0 = 1_700_000_000_000

  assert.equal(await triggerAgyEnvSync('/tmp/not-an-agy-account', t0), false)
  assert.equal(await triggerAgyEnvSync(homeA, t0), true)
  // Within 10-minute TTL -> cached, does not re-run
  assert.equal(await triggerAgyEnvSync(homeA, t0 + AGY_ENV_SYNC_TTL_MS - 1000), false)
  // Different HOME -> runs
  assert.equal(await triggerAgyEnvSync(homeB, t0 + 1000), true)
  // After TTL expires -> runs again
  assert.equal(await triggerAgyEnvSync(homeA, t0 + AGY_ENV_SYNC_TTL_MS + 1), true)

  const lines = (await readFile(syncLog, 'utf8')).trim().split('\n')
  assert.deepEqual(lines, [
    `--quiet ${homeA}`,
    `--quiet ${homeB}`,
    `--quiet ${homeA}`
  ])

  // AGY_ENV_SYNC_PATH='off' disables invocation
  process.env.AGY_ENV_SYNC_PATH = 'off'
  assert.equal(await triggerAgyEnvSync('/var/lib/agy-accounts/synth_off', t0), false)

  // Soft error handling during real AgyDriver launch: failing sync script warns and never breaks launch
  const failingScript = join(directory, 'failing_sync.py')
  await writeFile(failingScript, 'import sys\nsys.stderr.write("synthetic sync failure\\n")\nsys.exit(1)\n')
  process.env.AGY_ENV_SYNC_PATH = failingScript
  resetAgyEnvSyncCache()

  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  t.after(() => { console.warn = origWarn })

  const envLog = join(directory, 'env.ndjson')
  const driver = new AgyDriver(fixture)
  await runSingleAgyTurn(
    driver,
    makeAgyProfile(directory, { HOME: '/var/lib/agy-accounts/synth_fail', FAKE_ENV_LOG: envLog }),
    'hello despite sync error'
  )

  await until(() => warnings.some(msg => msg.includes('agy_env_sync failed')))
  const envRows = (await readFile(envLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, string | null>)
  assert.equal(envRows.length, 1)
  if (existsSync(DEFAULT_GH_CONFIG_DIR) && !process.env.GH_CONFIG_DIR) {
    assert.equal(envRows[0].GH_CONFIG_DIR, DEFAULT_GH_CONFIG_DIR)
  }
})
