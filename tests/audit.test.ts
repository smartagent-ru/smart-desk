import assert from 'node:assert/strict'
import { appendFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { importJsonl } from '../src/adapters/legacy-jsonl.js'
import { loadConfig, type ImportSource } from '../src/core/config.js'
import { openDb } from '../src/storage/db.js'
import { chatById, history, messageCounts } from '../src/storage/history.js'
import { chatTime, date, messageTime } from '../src/ui/components.js'
import { scratch } from './helpers.mjs'

test('Claude history keeps conversation text, original dates, context usage and initial read state', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const db = openDb(':memory:')
  t.after(() => db.close())
  const file = join(directory, 'archive.jsonl')
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, '[profiles.default.models."fixture-model"]\ncontext_tokens = 250000\n')
  const profile = loadConfig({ COCKPIT_CONFIG: configPath }).profiles.default
  const source: ImportSource = { file, id: 'legacy', chatId: 'archive', owner: 'reader', title: 'Archived chat',
    profileId: 'default', aliases: [], format: 'claude' }
  const earlier = '2025-12-01T10:00:00.417Z'
  const later = '2025-12-02T18:00:00.235Z'
  const frame = (type: string, content: unknown, fields: Record<string, unknown> = {}) => ({
    type, message: { role: 'assistant', content }, ...fields
  })
  const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  await writeFile(file, jsonl([
    frame('user', 'Without a timestamp'),
    frame('assistant', 'A later reply', { timestamp: later,
      message: { content: [{ type: 'text', text: 'A later reply' }], model: 'fixture-model', usage: { input_tokens: 9 } } }),
    frame('assistant', 'A date in the past', { timestamp: earlier }),
    frame('api-request-blob', 'Private metadata', { timestamp: later, usage: { input_tokens: 9999 } }),
    ...['system', 'queue-operation', 'attachment', 'file-history-snapshot'].map(type => frame(type, 'hidden')),
    ...['isMeta', 'isSidechain', 'isSynthetic'].map(flag => frame('user', 'hidden', { [flag]: true, timestamp: later })),
    frame('assistant', ' No response requested. '),
    frame('user', '[Request interrupted by user]'),
    frame('assistant', '<system-reminder>only\nmetadata</system-reminder>'),
    frame('user', '<command-message>compact</command-message>\n<command-name>/compact</command-name><command-args>some text</command-args>'),
    frame('user', '<system-reminder>metadata</system-reminder><task-notification>job\nfinished</task-notification>' +
      '<local-command-caveat>metadata</local-command-caveat><local-command-stdout>terminal</local-command-stdout>' +
      '<tools-used-before-summary>tools</tools-used-before-summary>' +
      '<command-message>review</command-message><command-name>/review</command-name><command-args>branch</command-args>'),
    frame('assistant', [{ type: 'thinking', text: 'x'.repeat(70_000) }], {
      usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 100 }
    })
  ]))
  await utimes(file, new Date(earlier), new Date('2025-11-30T00:00:00Z'))
  const options = { profile, readers: ['reader', 'shared-reader'] }
  assert.equal((await importJsonl(db, source, undefined, undefined, options)).inserted, 4)
  const rows = history(db, source.chatId, 20).messages
  const earlierAt = Date.parse('2025-12-01T10:00:00Z')
  const laterAt = Date.parse('2025-12-02T18:00:00Z')
  assert.deepEqual(rows.map(row => [row.role, row.text, row.createdAt]), [
    ['user', 'Without a timestamp', Date.parse('2025-11-30T00:00:00Z')],
    ['assistant', 'A date in the past', earlierAt],
    ['user', '/review branch', earlierAt],
    ['assistant', 'A later reply', laterAt]
  ])
  assert.equal(chatById(db, source.chatId)?.updated_at, laterAt)
  const usage = db.prepare('SELECT used,context_limit,updated_at FROM chat_usage').get()!
  assert.deepEqual({ ...usage }, { used: 35, context_limit: 250_000, updated_at: earlierAt })
  const readSeq = (reader: string) => Number(db.prepare('SELECT last_read_seq FROM user_chats WHERE user_id=?').get(reader)?.last_read_seq)
  const last = Number(db.prepare('SELECT max(row_id) AS row_id FROM messages').get()?.row_id)
  assert.equal(readSeq('reader'), last)
  assert.equal(readSeq('shared-reader'), last)
  assert.equal(messageCounts(db, source.chatId, last).unread_count, 0)
  await appendFile(file, jsonl([frame('assistant', 'Appended after import')]))
  assert.equal((await importJsonl(db, source, undefined, undefined, options)).inserted, 1)
  assert.equal(history(db, source.chatId, 20).messages.find(row => row.text === 'Appended after import')?.createdAt, earlierAt)
  assert.equal(readSeq('reader'), last)
  assert.equal(messageCounts(db, source.chatId, last).unread_count, 1)
  assert.equal(chatById(db, source.chatId)?.updated_at, laterAt)
})

test('Message, divider and sidebar dates use local calendar days and Russian weekdays', () => {
  const now = new Date(2026, 11, 5, 0, 15)
  const today = +new Date(2026, 11, 5, 0, 5)
  const yesterday = +new Date(2026, 11, 4, 23, 55)
  const tuesday = +new Date(2026, 11, 1, 18, 3)
  const lastYear = +new Date(2025, 11, 1, 18, 3)
  const values = [today, yesterday, tuesday, lastYear]
  assert.deepEqual(values.map(at => messageTime(at, now)), [
    'сегодня, 00:05', 'вчера, 23:55', 'вт 01.12, 18:03', 'пн 01.12.2025, 18:03'
  ])
  assert.deepEqual(values.map(at => date(at, now)), [
    'Сегодня · суббота, 5 декабря', 'Вчера · пятница, 4 декабря',
    'вторник, 1 декабря 2026 г.', 'понедельник, 1 декабря 2025 г.'
  ])
  assert.deepEqual(values.map(at => chatTime(at, now)), ['00:05', 'вчера', 'вт 01.12', 'пн 01.12'])
})
