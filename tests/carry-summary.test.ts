import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { CURRENT_MESSAGE_HEADER } from '../src/drivers/transport.js'
import { createServer } from '../src/server/index.js'
import type { ChatSummary, HistoryMessage, Receipt } from '../src/shared/protocol.js'
import {
  buildCarryText,
  CARRY_EARLY_SECTION_HEADER,
  CARRY_RECENT_SECTION_HEADER,
  CARRY_SUMMARY_BUDGET,
  CARRY_TEXT_BUDGET,
  readChatSummary,
  storeChatSummary
} from '../src/storage/context.js'
import { fixture, scratch, until } from './helpers.mjs'

type Driver = 'agy' | 'claude' | 'codex'
type Profile = 'default' | 'deepinfra' | 'codex'
type WireFrame = {
  content?: string
  text?: string
  method?: string
  params?: { input: { text: string }[] }
}

type SeedMessage = {
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  senderKind?: string
}

async function setup(t: TestContext) {
  const { directory, clean } = await scratch()
  const configPath = join(directory, 'test.toml')
  const logs = { agy: join(directory, 'agy.ndjson'), claude: join(directory, 'claude.ndjson'), codex: join(directory, 'codex.ndjson') }
  const workingDir = JSON.stringify(directory)
  await writeFile(configPath, `
[profiles.default]
driver = "agy"
cwd = ${workingDir}
env = { HOME = ${workingDir}, FAKE_STATE = ${JSON.stringify(logs.agy)} }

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
  const server = await createServer(loadConfig({
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AGY_BIN: fixture,
    COCKPIT_CLAUDE_BIN: resolve('tests/fixtures/fake-claude.mjs'),
    COCKPIT_CODEX_BIN: resolve('tests/fixtures/fake-codex.mjs')
  }))
  t.after(async () => {
    try { await server.app.close() } finally { await clean() }
  })

  async function request<T>(url: string, method: 'GET' | 'POST' | 'PUT', status: number, payload?: object): Promise<T> {
    const response = await server.app.inject({ url, method, payload, headers: { 'x-cockpit-user': 'local' } })
    assert.equal(response.statusCode, status, `${method} ${url}: ${response.body}`)
    return response.json()
  }
  const route = (chat: string, action: string) => `/api/chats/${chat}/${action}`
  const messages = async (chat: string) =>
    (await request<{ messages: HistoryMessage[] }>(route(chat, 'messages'), 'GET', 200)).messages

  return {
    db: server.db,
    async create(profileId: Profile) {
      return (await request<ChatSummary>('/api/chats', 'POST', 201, { profileId, title: 'Carry summary fixture' })).id
    },
    async send(chat: string, text: string) {
      const { ticket } = await request<Receipt>(route(chat, 'messages'), 'POST', 202, {
        text, clientMessageId: randomUUID()
      })
      return until(async () => (await messages(chat)).find(row => row.receipt?.ticket === ticket &&
        row.receipt.outcome === 'completed' && row.receipt.status === 'delivered'))
    },
    switchProfile: (chat: string, profileId: Profile) =>
      request<ChatSummary>(route(chat, 'profile'), 'PUT', 200, { profileId, carryContext: true }),
    seed(chat: string, items: SeedMessage[]) {
      const insert = server.db.prepare(
        'INSERT INTO messages(id,chat_id,role,text,created_at,sender_kind) VALUES (?,?,?,?,?,?)'
      )
      return items.map(item => {
        const result = insert.run(
          randomUUID(),
          chat,
          item.role,
          item.text,
          item.createdAt,
          item.senderKind ?? (item.role === 'assistant' ? 'agent' : 'human')
        )
        return Number(result.lastInsertRowid)
      })
    },
    async inputs(driver: Driver) {
      const wire = await readFile(logs[driver], 'utf8')
      const frames = wire.trim().split('\n').map(line => JSON.parse(line) as WireFrame)
      return frames.flatMap(frame => {
        const text = driver === 'agy' ? frame.content : driver === 'claude' ? frame.text
          : frame.method === 'turn/start' ? frame.params?.input[0]?.text : undefined
        return text === undefined ? [] : [text]
      })
    }
  }
}

test('long multi-day chat carries both compressed early history and verbatim recent transcript on profile switch', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const day1 = Date.UTC(2026, 11, 1, 9, 0)
  const day2 = Date.UTC(2026, 11, 2, 10, 0)
  const day5 = Date.UTC(2026, 11, 5, 11, 0)

  const longCodeBlock = '```ts\n' + 'const noisyImplementationLine = 1234567890;\n'.repeat(25) + '```'
  const rawLogs = [
    '2026-12-01T09:05:00.123Z DEBUG raw-trace-line-should-be-dropped',
    'at Object.run (/tmp/noisy/stack.js:42:13)',
    '{"level":"info","msg":"structured-log-noise-drop"}'
  ].join('\n')

  const seedItems: SeedMessage[] = [
    {
      role: 'user',
      createdAt: day1,
      text: [
        '## Архитектура биллинга',
        'Нужно перевести биллинг на идемпотентные вебхуки в src/billing/webhooks.ts по задаче PROJ-401.',
        longCodeBlock
      ].join('\n')
    },
    {
      role: 'assistant',
      createdAt: day1 + 60_000,
      text: [
        'Проверил текущую схему платежей.',
        rawLogs,
        'Итог: договорились хранить idempotency_key в таблице billing_events и ретраить только 5xx.'
      ].join('\n')
    },
    // Service noise in early history that must be filtered out of the early digest.
    { role: 'user', createdAt: day1 + 120_000, senderKind: 'service', text: 'Service healthcheck NOISE_SERVICE_EARLY_1 ok' },
    { role: 'user', createdAt: day1 + 180_000, senderKind: 'script', text: 'Watchdog script NOISE_SCRIPT_EARLY_2 ping' },
    { role: 'user', createdAt: day1 + 240_000, senderKind: 'human', text: '🤖 Служба NOISE_ROBOT_EARLY_3: metric=ok' },
    // Intermediate multi-day messages that overflow the 60 KB window.
    ...Array.from({ length: 10 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      createdAt: day2 + idx * 600_000,
      text: `Промежуточный этап ${idx + 1}: решение зафиксировано в docs/plan-${idx + 1}.md.\n` + `подробности-этапа-${idx + 1} `.repeat(150)
    })),
    // Recent messages (>48 KB total together with above, so overall >75 KB).
    ...Array.from({ length: 12 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      createdAt: day5 + idx * 60_000,
      text: `Свежая переписка #${idx + 1}: актуальный контекст релиза.\n` + `recent-payload-${idx + 1}-`.repeat(180)
    }))
  ]

  s.seed(chat, seedItems)

  const directCarry = buildCarryText(s.db, chat)
  assert.ok(directCarry.length <= CARRY_TEXT_BUDGET, `carry fits in ${CARRY_TEXT_BUDGET} chars (got ${directCarry.length})`)
  const earlyIndex = directCarry.indexOf(CARRY_EARLY_SECTION_HEADER)
  const recentIndex = directCarry.indexOf(CARRY_RECENT_SECTION_HEADER)
  assert.ok(earlyIndex > 0, 'includes early summary section header')
  assert.ok(recentIndex > earlyIndex, 'recent transcript section follows early summary section')

  const earlySection = directCarry.slice(earlyIndex, recentIndex)
  const recentSection = directCarry.slice(recentIndex)
  assert.ok(earlySection.length <= CARRY_SUMMARY_BUDGET + CARRY_EARLY_SECTION_HEADER.length + 8)

  // Early facts/decisions from Day 1 are preserved without service noise, code blocks, or raw logs.
  assert.ok(earlySection.includes('Архитектура биллинга'))
  assert.ok(earlySection.includes('PROJ-401'))
  assert.ok(earlySection.includes('src/billing/webhooks.ts'))
  assert.ok(earlySection.includes('idempotency_key'))
  assert.ok(earlySection.includes('2026-12-01'))
  assert.ok(!earlySection.includes('NOISE_SERVICE_EARLY_1'))
  assert.ok(!earlySection.includes('NOISE_SCRIPT_EARLY_2'))
  assert.ok(!earlySection.includes('NOISE_ROBOT_EARLY_3'))
  assert.ok(!earlySection.includes('noisyImplementationLine'))
  assert.ok(!earlySection.includes('raw-trace-line-should-be-dropped'))
  assert.ok(!earlySection.includes('structured-log-noise-drop'))

  // Recent messages appear verbatim in chronological order.
  assert.ok(recentSection.includes('Свежая переписка #12: актуальный контекст релиза.'))
  assert.ok(recentSection.includes('recent-payload-12-'))

  // Verify switching profile delivers the same two-section carry text to the target engine.
  await s.switchProfile(chat, 'deepinfra')
  await s.send(chat, 'Продолжай задачу PROJ-401')

  const [prompt] = await s.inputs('claude')
  assert.ok(prompt.includes(CARRY_EARLY_SECTION_HEADER))
  assert.ok(prompt.includes(CARRY_RECENT_SECTION_HEADER))
  assert.ok(prompt.includes('PROJ-401'))
  assert.ok(prompt.includes('Свежая переписка #12: актуальный контекст релиза.'))
  assert.ok(prompt.endsWith(`\n\n${CURRENT_MESSAGE_HEADER}Продолжай задачу PROJ-401`))
})

test('stored chat_summaries entry is included first without duplicating covered early messages', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const day1 = Date.UTC(2026, 11, 1, 10, 0)
  const day3 = Date.UTC(2026, 11, 3, 10, 0)
  const day6 = Date.UTC(2026, 11, 6, 10, 0)

  const earlyRowIds = s.seed(chat, [
    { role: 'user', createdAt: day1, text: 'COVERED_EARLY_MARKER_ALPHA: обсуждали миграцию БД.' },
    { role: 'assistant', createdAt: day1 + 60_000, text: 'COVERED_EARLY_MARKER_BETA: согласовали схему.' }
  ])
  const coveredUpTo = earlyRowIds[earlyRowIds.length - 1]
  storeChatSummary(s.db, chat, 'Сохранённое резюме дня 1: утверждена схема миграции БД v2.', coveredUpTo)

  s.seed(chat, [
    { role: 'user', createdAt: day3, text: 'UNCOVERED_DAY3_MARKER: добавили ретраи в src/core/queue.ts.' },
    { role: 'assistant', createdAt: day3 + 60_000, text: 'Итог дня 3: ретраи проверены, всё стабильно.' },
    ...Array.from({ length: 20 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      createdAt: day6 + idx * 60_000,
      text: `Финальная переписка #${idx + 1}\n` + `final-block-${idx + 1}-`.repeat(240)
    }))
  ])

  const carry = buildCarryText(s.db, chat)
  const earlyIndex = carry.indexOf(CARRY_EARLY_SECTION_HEADER)
  const recentIndex = carry.indexOf(CARRY_RECENT_SECTION_HEADER)
  assert.ok(earlyIndex > 0 && recentIndex > earlyIndex)

  const earlySection = carry.slice(earlyIndex, recentIndex)
  const savedIdx = earlySection.indexOf('Сохранённое резюме дня 1: утверждена схема миграции БД v2.')
  const uncoveredIdx = earlySection.indexOf('UNCOVERED_DAY3_MARKER')
  assert.ok(savedIdx >= 0, 'stored summary is present in early section')
  assert.ok(uncoveredIdx > savedIdx, 'uncovered early digest follows the stored summary')
  assert.ok(!earlySection.includes('COVERED_EARLY_MARKER_ALPHA'), 'covered early user message is not duplicated')
  assert.ok(!earlySection.includes('COVERED_EARLY_MARKER_BETA'), 'covered early assistant message is not duplicated')
})

test('short chat under 60 KB does not emit a redundant compressed early history block', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const now = Date.UTC(2026, 11, 10, 12, 0)
  const [firstRowId] = s.seed(chat, [
    { role: 'user', createdAt: now, text: 'Короткий вопрос про конфигурацию.' },
    { role: 'assistant', createdAt: now + 60_000, text: 'Короткий ответ про конфигурацию.' }
  ])
  // Even if a stored summary exists, a short chat that fits completely should not duplicate it.
  storeChatSummary(s.db, chat, 'Резюме короткого чата', firstRowId)

  const carry = buildCarryText(s.db, chat)
  assert.ok(!carry.includes(CARRY_EARLY_SECTION_HEADER), 'no early summary section for short chat')
  assert.ok(!carry.includes(CARRY_RECENT_SECTION_HEADER), 'no redundant recent header for short chat')
  assert.ok(carry.includes('Короткий вопрос про конфигурацию.'))
  assert.ok(carry.includes('Короткий ответ про конфигурацию.'))
})

test('native /compact persists a deterministic chat summary in chat_summaries', async t => {
  const s = await setup(t)
  const chat = await s.create('codex')
  await s.send(chat, 'Договорились использовать SQLite WAL в src/storage/db.ts')
  assert.equal(readChatSummary(s.db, chat), null)

  await s.send(chat, '/compact')
  const saved = readChatSummary(s.db, chat)
  assert.ok(saved, 'chat_summaries row created after /compact')
  assert.ok(saved.upToRowId > 0)
  assert.ok(saved.summaryText.includes('SQLite WAL'))
})

test('byteBudget mode strictly bounds UTF-8 byte length with early summary enabled', async t => {
  const s = await setup(t)
  const chat = await s.create('default')
  const base = Date.UTC(2026, 11, 1, 8, 0)
  s.seed(chat, Array.from({ length: 20 }, (_, idx) => ({
    role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    createdAt: base + idx * 60_000,
    text: `Решение #${idx + 1}: кириллический текст для проверки лимита байт ` + 'я'.repeat(400)
  })))

  const byteBudget = 4_000
  const carry = buildCarryText(s.db, chat, { byteBudget })
  assert.ok(Buffer.byteLength(carry) <= byteBudget, `byte length ${Buffer.byteLength(carry)} <= ${byteBudget}`)
  assert.ok(carry.includes(CARRY_EARLY_SECTION_HEADER))
  assert.ok(carry.includes(CARRY_RECENT_SECTION_HEADER))
})
