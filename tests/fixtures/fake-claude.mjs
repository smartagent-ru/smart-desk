#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('--resume --include-partial-messages --input-format stream-json --output-format stream-json')
  process.exit(0)
}
const streamArgs = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages']
if (args.slice(0, streamArgs.length).join(' ') !== streamArgs.join(' ')) process.exit(20)
const session_id = 'fixture-claude-session'
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null
if (resume !== null && resume !== session_id) process.exit(21)

const log = process.env.FAKE_CLAUDE_LOG
const record = frame => { if (log) appendFileSync(log, JSON.stringify({ pid: process.pid, ...frame }) + '\n') }
const write = frame => console.log(JSON.stringify({ session_id, ...frame }))
const event = payload => write({ type: 'stream_event', event: payload })
const usage = { input_tokens: 17, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 }
process.on('SIGINT', () => { record({ signal: 'SIGINT' }); process.exit(130) })

for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line)
  const text = input.message?.content?.[0]?.text
  if (input.type !== 'user' || input.session_id !== (resume ?? '') || typeof text !== 'string') process.exit(22)
  record({ resume, text })
  write({ type: 'system', subtype: 'init', model: 'fixture-claude' })
  event({ type: 'message_start', message: { id: 'message-' + process.pid, usage } })
  event({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude: ' } })
  await sleep(80)
  event({ type: 'content_block_delta', delta: { type: 'text_delta', text } })
  if (text === 'interrupt') await sleep(9000)
  else await sleep(80)
  write({ type: 'assistant', message: { id: 'message-' + process.pid, content: [{ type: 'text', text: 'Claude: ' + text }], usage } })
  write({ type: 'result', subtype: 'success', is_error: false, modelUsage: { 'fixture-claude': { contextWindow: 4096 } } })
}
