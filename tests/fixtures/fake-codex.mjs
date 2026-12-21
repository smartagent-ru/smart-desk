#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2)
const methods = ['thread/start', 'thread/resume', 'thread/unsubscribe', 'turn/start', 'turn/steer', 'turn/interrupt',
  'thread/goal/set', 'thread/goal/get', 'thread/goal/clear', 'thread/compact/start']
if (args.includes('generate-json-schema')) {
  const directory = args[args.indexOf('--out') + 1]
  mkdirSync(join(directory, 'v2'), { recursive: true })
  writeFileSync(join(directory, 'ClientRequest.json'), JSON.stringify(methods))
  writeFileSync(join(directory, 'v2', 'ThreadGoalSetParams.json'), JSON.stringify(['active', 'paused']))
  process.exit(0)
}
if (args.join(' ') !== 'app-server --listen stdio://') process.exit(20)

const log = process.env.FAKE_CODEX_LOG
const gate = process.env.FAKE_CODEX_CLOSE_GATE
function record(frame) {
  if (log) appendFileSync(log, JSON.stringify({ pid: process.pid, ...frame }) + '\n')
}
function priorFrames() {
  return log && existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []
}
function running(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false }
}

const write = frame => console.log(JSON.stringify(frame))
const result = (id, value = {}) => write({ id, result: value })
const reject = id => write({ id, error: { code: -32602, message: 'Unexpected fixture request' } })
const notify = (method, params) => write({ method, params })
const threads = new Set()
const turns = new Map()
const goals = new Map()
const approvals = new Map()

function finish(turn, status) {
  turns.delete(turn.id)
  notify('turn/completed', { threadId: turn.threadId, turn: { id: turn.id, status } })
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params = {}, result: reply } = JSON.parse(line)
  const { threadId, turnId } = params
  const previous = method === 'initialize' ? priorFrames().filter(frame => frame.method === 'initialize').at(-1) : undefined
  record({ id, method, params, reply, ...(previous && { previousAlive: running(previous.pid) }) })
  if (method === 'initialize') result(id)
  else if (method === 'initialized') continue
  else if (method === 'account/read') result(id, { account: process.env.FAKE_CODEX_QUOTAS
    ? { type: 'chatgpt', planType: 'fixture' } : { type: 'apiKey' } })
  else if (method === 'account/rateLimits/read') result(id, { rateLimits: {
    primary: { windowDurationMins: 300, usedPercent: 28 },
    secondary: { windowDurationMins: 10_080, usedPercent: 62 }
  } })
  else if (method === 'thread/start' || method === 'thread/resume') {
    const thread = method === 'thread/start' ? 'thread-' + randomUUID() : threadId
    const history = method === 'thread/resume' ? priorFrames() : []
    if (method === 'thread/resume' && (!params.excludeTurns ||
        !history.some(frame => frame.startedThread === thread))) {
      reject(id)
      continue
    }
    const lastGoal = history.findLast(frame => frame.goalThread === thread)
    if (lastGoal) goals.set(thread, lastGoal.goal)
    threads.add(thread)
    if (method === 'thread/start') record({ startedThread: thread })
    result(id, { thread: { id: thread, status: { type: 'idle' } }, model: 'fixture-codex' })
  } else if (method === undefined && approvals.has(id)) {
    const turn = approvals.get(id)
    approvals.delete(id)
    if (reply?.decision !== 'accept' && reply?.decision !== 'decline') process.exit(21)
    finish(turn, 'completed')
  } else if (!threads.has(threadId)) reject(id)
  else if (method === 'thread/unsubscribe') {
    for (let attempts = 0; gate && !existsSync(gate) && attempts < 250; attempts++) await sleep(20)
    threads.delete(threadId)
    result(id)
  } else if (method === 'thread/goal/set') {
    const goal = { objective: params.objective ?? goals.get(threadId)?.objective, status: params.status, updatedAt: 123 }
    goals.set(threadId, goal)
    record({ goalThread: threadId, goal })
    result(id, { goal })
  } else if (method === 'thread/goal/get') result(id, { goal: goals.get(threadId) ?? null })
  else if (method === 'thread/goal/clear') {
    goals.delete(threadId)
    record({ goalThread: threadId, goal: null })
    result(id, { cleared: true })
  } else if (method === 'thread/compact/start') {
    const turn = { id: 'compact-' + randomUUID(), threadId }
    notify('turn/started', { threadId, turn: { id: turn.id, status: 'inProgress' } })
    result(id)
    notify('thread/tokenUsage/updated', { threadId, tokenUsage: { last: { totalTokens: 12 }, modelContextWindow: 2048 } })
    finish(turn, 'completed')
  } else if (method === 'turn/start') {
    const text = (params.input[0]?.text ?? '').split('\n\nТекущее сообщение:\n').at(-1)
    const turn = { id: 'turn-' + randomUUID(), threadId }
    turns.set(turn.id, turn)
    result(id, { turn: { id: turn.id, status: 'inProgress' } })
    notify('item/agentMessage/delta', { threadId, turnId: turn.id, delta: 'Codex: ' + text })
    notify('thread/tokenUsage/updated', { threadId, tokenUsage: { last: { totalTokens: 42 }, modelContextWindow: 2048 } })
    if (text === 'approval') {
      const requestId = 'approval-' + turn.id
      approvals.set(requestId, turn)
      write({ id: requestId, method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId: turn.id, command: 'fixture-action' } })
    } else if (text !== 'interrupt') finish(turn, 'completed')
  } else if (method === 'turn/steer') {
    const target = turns.get(params.expectedTurnId)
    if (!target || target.threadId !== threadId || process.env.FAKE_CODEX_STEER_FAIL === '1') {
      reject(id)
    } else {
      const steerText = (params.input?.[0]?.text ?? '').split('\n\nТекущее сообщение:\n').at(-1)
      result(id, { turnId: target.id })
      notify('item/agentMessage/delta', { threadId, turnId: target.id, delta: ' + Steer: ' + steerText })
      if (steerText === 'finish') finish(target, 'completed')
    }
  } else if (method === 'turn/interrupt' && turns.get(turnId)?.threadId === threadId) {
    result(id)
    finish(turns.get(turnId), 'interrupted')
  } else reject(id)
}
