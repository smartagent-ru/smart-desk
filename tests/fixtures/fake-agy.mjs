#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('--output-format stream-json --input-format stream-json --conversation')
  process.exit(0)
}
if (args[args.indexOf('--output-format') + 1] !== 'stream-json' || args[args.indexOf('--input-format') + 1] !== 'stream-json') {
  process.exit(20)
}
if (process.env.FAKE_ENV_LOG) {
  appendFileSync(process.env.FAKE_ENV_LOG, JSON.stringify({
    HOME: process.env.HOME ?? null,
    GH_CONFIG_DIR: process.env.GH_CONFIG_DIR ?? null,
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
    HTTP_PROXY: process.env.HTTP_PROXY ?? null,
    ALL_PROXY: process.env.ALL_PROXY ?? null,
    https_proxy: process.env.https_proxy ?? null,
    http_proxy: process.env.http_proxy ?? null,
    all_proxy: process.env.all_proxy ?? null,
    NO_PROXY: process.env.NO_PROXY ?? null,
    no_proxy: process.env.no_proxy ?? null
  }) + '\n')
}
const resumed = args.includes('--conversation')
const conversationId = resumed ? args[args.indexOf('--conversation') + 1] : 'fixture-conversation'
const write = frame => console.log(JSON.stringify(frame))
const step = (step_index, step_type, state, rest = {}) => write({
  event: 'step_update', step_update: { conversation_id: conversationId, step_index, step_type, state, ...rest }
})
const result = fields => write({ event: 'result', result: { conversation_id: conversationId, ...fields } })
write({ event: 'init', conversation_id: conversationId, init: { model: 'fixture-model' } })

let index = 0
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  const prompt = frame.message?.content
  if (frame.event !== 'user' || typeof prompt !== 'string') process.exit(21)
  const content = prompt.split('\n\nТекущее сообщение:\n').at(-1)
  const stateFile = process.env.FAKE_STATE
  let prior = []
  if (stateFile) {
    try { prior = readFileSync(stateFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch {}
    appendFileSync(stateFile, JSON.stringify({ content: prompt, resumed, pid: process.pid }) + '\n')
  }
  const attempt = prior.filter(row => row.content === prompt).length
  if (content.startsWith('recover') && attempt < 2) {
    if (!attempt) console.error('stream input cancelled')
    result({ status: 'CANCELED', response: '', finished_reason: 'interrupted', input_accepted: false })
    if (!attempt) process.exit(3)
    continue
  }
  if (content.startsWith('ambiguous')) {
    console.error('stream input cancelled')
    result({ status: 'CANCELED', response: '', finished_reason: 'interrupted' })
    process.exit(3)
  }
  step(index++, 'user_input', 'DONE')
  if (content.startsWith('silent-crash')) process.exit(9)
  if (content.startsWith('stop-me')) await sleep(9000)
  if (content.startsWith('wave-question')) step(index++, 'thinking', 'DONE', { text: 'synthetic private trace' })
  const toolIndex = index++
  const tool = content.startsWith('slow')
    ? { tool_name: 'run_command', tool_input: { CommandLine: 'npm run build' } }
    : { tool_name: 'fixture_tool' }
  step(toolIndex, 'tool', 'ACTIVE', tool)
  if (content.startsWith('delegate')) {
    step(index++, 'tool', 'ACTIVE', { subagent_info: { subagents: [{ conversation_id: 'fixture-delegate', title: 'Проверка' }] } })
    step(index++, 'tool', 'DONE', { subagent_info: { subagents: [
      { conversation_id: 'fixture-delegate', title: 'Проверка', status: 'done', result: 'Готово' }
    ] } })
  }
  await sleep(content.startsWith('slow') ? 450 : 90)
  let answer = `Ответ: ${content.split('\n')[0]}\n\n\`\`\`text\nfixture output\n\`\`\``
  const paths = content.split('\n').filter(text => /[a-f0-9]{64}\.png$/.test(text))
  if (paths.length) {
    const bytes = readFileSync(paths[0])
    if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') process.exit(22)
    answer = 'Изображение прочитано: ' + bytes.length + ' байт'
  }
  if (content.startsWith('wave-question')) {
    const file = process.env.FAKE_LINK_PATH
    answer = '❓ Нужен ваш ответ: ' + content.split(' ')[1] +
      '\n\nСм. [файл](' + (file ? pathToFileURL(file).href : 'file:///workspace/notes.md') + ') с заметками.' +
      (file ? '\n\nПуть ' + file : '') + '\n\n```text\nfixture output\n```'
  }
  const document = content.split('\n').find(text => /[a-f0-9]{64}\.txt$/.test(text))
  if (document) answer = 'Документ прочитан: ' + readFileSync(document, 'utf8')
  step(toolIndex, 'tool', 'DONE', { tool_name: tool.tool_name })
  step(index++, 'agent_response', 'ACTIVE', { text_delta: answer.slice(0, 10) })
  await sleep(content.startsWith('slow') ? 180 : 60)
  step(index++, 'agent_response', 'DONE', { text_delta: answer.slice(10), usage: { input_tokens: 300, context_limit: 1000 } })
  result({ status: 'SUCCESS', response: answer })
}
