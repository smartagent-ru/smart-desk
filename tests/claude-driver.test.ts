import assert from 'node:assert/strict'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClaudeDriver } from '../src/drivers/claude.js'
import type { DriverEvent } from '../src/drivers/types.js'
import type { Profile } from '../src/core/config.js'
import { scratch } from './helpers.mjs'

async function makeFakeClaude(directory: string) {
  const scriptPath = join(directory, 'fake-claude-edge.mjs')
  const statePath = join(directory, 'attempts.json')
  const script = `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const statePath = process.env.FAKE_STATE
const mode = process.env.FAKE_MODE || 'ok'
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { count: 0 }
state.count += 1
writeFileSync(statePath, JSON.stringify(state))

const session_id = 'synthetic-claude-session'
const write = frame => console.log(JSON.stringify({ session_id, ...frame }))
const event = payload => write({ type: 'stream_event', event: payload })

for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line)
  const text = input.message?.content?.[0]?.text || ''
  write({ type: 'system', subtype: 'init', model: 'synthetic-claude' })

  if (mode === 'fail-zero-usage') {
    const padding = 'x'.repeat(2100)
    process.stderr.write('HTTP 429 Too Many Requests {"password":"synthetic-json-pass-999","api_key":"synthetic-json-key-888"} Authorization: Bearer secret-token-123 ' + padding + '\\n')
    write({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { 'synthetic-claude': { contextWindow: 200000 } },
    })
    process.exit(1)
  }

  if (mode === 'compact-zero-usage') {
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 0 },
      modelUsage: { 'synthetic-claude': { contextWindow: 200000 } },
    })
    process.exit(0)
  }

  if (mode === 'empty-then-ok' && state.count === 1) {
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '',
      usage: { input_tokens: 0 },
      modelUsage: { 'synthetic-claude': { contextWindow: 200000 } },
    })
    process.exit(0)
  }

  if (mode === 'error-then-ok' && state.count === 1) {
    process.stderr.write('502 Bad Gateway\\n')
    write({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      usage: { input_tokens: 0 },
      modelUsage: { 'synthetic-claude': { contextWindow: 200000 } },
    })
    process.exit(1)
  }

  const usage = { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 }
  event({ type: 'message_start', message: { id: 'msg-' + state.count, usage } })
  event({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Recovered: ' + text } })
  write({ type: 'assistant', message: { id: 'msg-' + state.count, content: [{ type: 'text', text: 'Recovered: ' + text }], usage } })
  write({ type: 'result', subtype: 'success', is_error: false, modelUsage: { 'synthetic-claude': { contextWindow: 200000 } } })
  process.exit(0)
}
`
  await writeFile(scriptPath, script, 'utf8')
  await chmod(scriptPath, 0o755)
  return { scriptPath, statePath }
}

function makeProfile(cwd: string, env: Record<string, string>): Profile {
  return { id: 'claude-test', label: 'Claude Test', driver: 'claude', cwd, args: [], env }
}

async function runSingleTurn(scriptPath: string, profile: Profile, text: string) {
  const driver = new ClaudeDriver(scriptPath, 30)
  const session = await driver.open({ chatId: 'chat-1', cwd: profile.cwd, profile, generation: 1 })
  const events: DriverEvent[] = []
  const reading = (async () => {
    for await (const event of session.events) {
      events.push(event)
      if (event.type === 'turnEnd') break
    }
  })()
  await session.send({ id: 'turn-1', text, quote: null, attachments: [] })
  await reading
  await session.close()
  return events
}

test('failed/empty turn with usage=0 does not emit usage: 0 and logs allowlisted diagnostic', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const { scriptPath, statePath } = await makeFakeClaude(directory)
  const profile = makeProfile(directory, { FAKE_STATE: statePath, FAKE_MODE: 'fail-zero-usage' })

  const warnings: unknown[][] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  t.after(() => { console.warn = origWarn })

  const events = await runSingleTurn(scriptPath, profile, 'hello')
  const usageEvents = events.filter(e => e.type === 'usage')
  assert.equal(usageEvents.length, 0, 'must not emit usage when used === 0 on non-compact turn')

  const turnEnd = events.find(e => e.type === 'turnEnd')
  assert.ok(turnEnd && turnEnd.type === 'turnEnd')
  assert.equal(turnEnd.outcome, 'failed')

  const state = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(state.count, 2, 'must have retried once before failing')

  const diag = warnings.find(args => args[0] === '[claude] turn failed')
  assert.ok(diag, 'must log [claude] turn failed diagnostic')
  const payload = diag[1] as Record<string, unknown>
  assert.equal(payload.subtype, 'error_during_execution')
  assert.equal(payload.is_error, true)
  assert.equal(payload.attempt, 1)
  assert.equal(payload.stderr, undefined)
  assert.equal(payload.stderrClass, 'rate_limit')
  assert.equal(typeof payload.stderrBytes, 'number')
  assert.ok((payload.stderrBytes as number) > 2048)
  const serialized = JSON.stringify(payload)
  assert.ok(!serialized.includes('synthetic-json-pass-999'), 'must not leak JSON password')
  assert.ok(!serialized.includes('synthetic-json-key-888'), 'must not leak JSON api_key')
  assert.ok(!serialized.includes('secret-token-123'), 'must not leak bearer token')
})

test('/compact turn with usage=0 still emits usage: 0', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const { scriptPath, statePath } = await makeFakeClaude(directory)
  const profile = makeProfile(directory, { FAKE_STATE: statePath, FAKE_MODE: 'compact-zero-usage' })

  const events = await runSingleTurn(scriptPath, profile, '/compact')
  const usageEvents = events.filter(e => e.type === 'usage')
  assert.equal(usageEvents.length, 1)
  assert.equal(usageEvents[0].used, 0)
  assert.equal(usageEvents[0].limit, 200000)

  const turnEnd = events.find(e => e.type === 'turnEnd')
  assert.ok(turnEnd && turnEnd.type === 'turnEnd')
  assert.equal(turnEnd.outcome, 'completed')
})

test('0-step emptySilent turn automatically retries once and completes on second attempt', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const { scriptPath, statePath } = await makeFakeClaude(directory)
  const profile = makeProfile(directory, { FAKE_STATE: statePath, FAKE_MODE: 'empty-then-ok' })

  const events = await runSingleTurn(scriptPath, profile, 'ping')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(state.count, 2)

  const usageEvents = events.filter(e => e.type === 'usage')
  assert.ok(usageEvents.length > 0)
  assert.ok(usageEvents.every(e => e.used > 0), 'must never emit usage: 0 from failed first attempt')

  const turnEnds = events.filter(e => e.type === 'turnEnd')
  assert.equal(turnEnds.length, 1)
  assert.equal(turnEnds[0].outcome, 'completed')
  assert.equal(turnEnds[0].text, 'Recovered: ping')
})

test('0-step error turn automatically retries once and completes on second attempt', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const { scriptPath, statePath } = await makeFakeClaude(directory)
  const profile = makeProfile(directory, { FAKE_STATE: statePath, FAKE_MODE: 'error-then-ok' })

  const events = await runSingleTurn(scriptPath, profile, 'retry me')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(state.count, 2)

  const turnEnds = events.filter(e => e.type === 'turnEnd')
  assert.equal(turnEnds.length, 1)
  assert.equal(turnEnds[0].outcome, 'completed')
  assert.equal(turnEnds[0].text, 'Recovered: retry me')
})
