import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { fixture, png, scratch, until } from './helpers.mjs'

function mockSpeech() {
  const calls = []
  let current
  window.ttsCalls = calls
  window.finishTts = () => {
    const utterance = current
    current = undefined
    utterance?.onend?.()
  }
  Object.defineProperty(window, 'speechSynthesis', { value: {
    paused: false,
    getVoices: () => [],
    speak(utterance) {
      current = utterance
      calls.push({ text: utterance.text, rate: utterance.rate })
      queueMicrotask(() => utterance.onstart?.())
    },
    pause() { this.paused = true },
    resume() { this.paused = false },
    cancel() { this.paused = false; current = undefined }
  } })
}

test('release RSS and responsive real REST/WS UI', { timeout: 150_000 }, async t => {
  const { directory, clean } = await scratch()
  const config = join(directory, 'smoke.toml')
  const quotaFile = join(directory, 'quotas.json')
  const accountQuotaFile = join(directory, 'account-quotas.json')
  const note = join(directory, 'notes.md')
  const noteUrl = '/api/files?' + new URLSearchParams({ path: note })
  const delegateLog = join(directory, 'worker.out')
  const delegateLogUrl = '/api/files?' + new URLSearchParams({ path: delegateLog })
  const bridgeTranscript = join(directory, 'bridge.jsonl')
  const bridgeScript = join(directory, 'bridge.mjs')
  const bridgeStatus = join(directory, 'bridge-status.json')
  await writeFile(bridgeStatus, '{}')
  await writeFile(note, 'Synthetic preview')
  await writeFile(delegateLog, 'Synthetic worker log')
  await writeFile(bridgeTranscript, JSON.stringify({ id: 'legacy-seed', role: 'assistant', text: 'История моста', createdAt: 1 }) + '\n')
  await writeFile(bridgeScript, `
import { appendFile } from 'node:fs/promises'
const [file, text] = process.argv.slice(2)
const at = Date.now()
await appendFile(file, [
  { id: 'input', role: 'user', text: '\\u2063\\u200c\\u200b\\u200c\\u2063' + text, createdAt: at },
  { id: 'reply', role: 'assistant', text: 'Ответ через мост', createdAt: at + 1 }
].map(row => JSON.stringify(row) + '\\n').join(''))
`)
  await writeFile(quotaFile, JSON.stringify({ fiveHour: 12, weekly: 35 }))
  await writeFile(accountQuotaFile, JSON.stringify({ accounts: [{ provider: 'google', nick: 'agy-work',
    quota_cache: { 'gemini-5h': { remaining_pct: 94 }, 'gemini-weekly': { remaining_pct: 4 },
      '3p-5h': { remaining_pct: 40 }, '3p-weekly': { remaining_pct: 0 } } }] }))
  const codexLog = join(directory, 'codex.ndjson')
  await writeFile(config, `
[profiles.default]
driver = "agy"
env = { FAKE_LINK_PATH = ${JSON.stringify(note)} }

[profiles.agy-work]
driver = "agy"
label = "Рабочий профиль"
models = { "fixture-agy-pro" = {}, "fixture-agy-fast" = {}, "fixture-agy-lite" = {}, "gemini-4-neon-medium" = {}, "claude-sonnet-4-6" = {} }

[profiles.agy-lab]
driver = "agy"
label = "Лабораторный профиль"
models = { "fixture-lab-pro" = {}, "fixture-lab-fast" = {}, "fixture-lab-lite" = {} }

[profiles.codex]
driver = "codex"
label = "Синтетический профиль"
model = "fixture-codex"
env = { FAKE_CODEX_LOG = ${JSON.stringify(codexLog)}, FAKE_CODEX_QUOTAS = "1" }

[[quotas.sources]]
profile = "default"
file = ${JSON.stringify(quotaFile)}

[[quotas.sources]]
profile = "agy-work"
format = "accounts-snapshot"
file = ${JSON.stringify(accountQuotaFile)}

[legacy]
status_command = ${JSON.stringify([process.execPath, '-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', bridgeStatus])}

[[legacy.sources]]
id = "smoke-bridge"
chat_id = "smoke-bridge"
native_id = "native-fixture"
title = "Чат моста"
owner = "local"
file = ${JSON.stringify(bridgeTranscript)}
bridge_send_command = ${JSON.stringify([process.execPath, bridgeScript, bridgeTranscript, '{text}'])}
`)
  const server = spawn('./start.sh', ['start'], {
    env: { ...process.env, COCKPIT_CONFIG: config, COCKPIT_DATA_DIR: directory, COCKPIT_PORT: '0', COCKPIT_IDLE_MINUTES: '0',
      COCKPIT_HOST: '127.0.0.1', COCKPIT_AUTH_MODE: 'proxy', COCKPIT_AGY_BIN: fixture,
      COCKPIT_CODEX_BIN: resolve('tests/fixtures/fake-codex.mjs') },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  let errors = ''
  server.stdout.on('data', chunk => { output += chunk })
  server.stderr.on('data', chunk => { errors += chunk })
  let browser
  t.after(async () => {
    await browser?.close()
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit')
      server.kill('SIGTERM')
      await exited
    }
    await clean()
  })
  const address = await until(() => {
    if (server.exitCode !== null) throw new Error(errors)
    return output.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
  })
  assert.equal((await fetch(address + '/api/health')).status, 200)
  await t.test('public PWA files have the expected MIME types and icon sizes', async () => {
    const files = [
      ['/manifest.webmanifest', 'application/manifest+json'],
      ['/sw.js', 'application/javascript'],
      ['/icon-192.png', 'image/png', 192],
      ['/icon-512.png', 'image/png', 512],
      ['/apple-touch-icon.png', 'image/png', 180]
    ]
    for (const [path, mime, size] of files) {
      const response = await fetch(address + path, { redirect: 'manual' })
      assert.equal(response.status, 200, path)
      assert.equal(response.headers.get('content-type').split(';')[0], mime, path)
      if (path === '/sw.js') {
        assert.equal(response.headers.get('cache-control'), 'no-cache, no-store, must-revalidate', path)
        const swText = await response.text()
        assert.doesNotMatch(swText, /addEventListener\(\s*['"]fetch['"]/)
        assert.match(swText, /skipWaiting\(\)/)
        assert.match(swText, /clients\.claim\(\)/)
      } else if (size) {
        const data = Buffer.from(await response.arrayBuffer())
        assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', path)
        assert.deepEqual([data.readUInt32BE(16), data.readUInt32BE(20)], [size, size], path)
      } else if (path === '/manifest.webmanifest') {
        assert.equal(response.headers.get('cache-control'), 'no-cache', path)
        const manifest = await response.json()
        assert.equal(manifest.name, 'Smart Desk')
        assert.equal(manifest.short_name, 'Smart Desk')
        assert.equal(manifest.display, 'standalone')
        assert.ok(manifest.icons.some(icon => icon.purpose === 'maskable'))
      }
    }
  })
  async function memory() {
    const status = await readFile(`/proc/${server.pid}/status`, 'utf8')
    const kib = Number(status.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1])
    assert.ok(kib > 0 && kib <= 97_656, `RSS ${kib} KiB exceeds 100 MB`)
    const children = await readFile(`/proc/${server.pid}/task/${server.pid}/children`, 'utf8')
    assert.equal(children.trim(), '', 'The RSS check requires no child CLI')
    const rollup = await readFile(`/proc/${server.pid}/smaps_rollup`, 'utf8')
    const pss = Number(rollup.match(/^Pss:\s+(\d+)\s+kB/m)?.[1])
    assert.ok(pss > 0)
    return `RSS=${kib} KiB, PSS=${pss} KiB, child CLI=0`
  }
  t.diagnostic(`release pid=${server.pid} idle ${await memory()}`)
  const proxyHeaders = { 'x-cockpit-user': 'local' }
  const proxyFetch = (path, options = {}) => fetch(path, { ...options, headers: { ...proxyHeaders, ...options.headers } })
  async function post(path, body) {
    const response = await proxyFetch(address + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.ok(response.ok, `POST ${path}: ${response.status}`)
    return response.json()
  }
  const operatorPassword = 'synthetic browser passphrase'
  assert.equal((await proxyFetch(address + '/api/auth/me')).status, 200)
  assert.equal((await proxyFetch(address + '/api/users/local', { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: operatorPassword, displayName: 'Оператор теста' }) })).status, 200)
  const first = await post('/api/chats', { title: 'Проверка релиза' })
  const notesChat = await post('/api/chats', { title: 'Заметки' })
  await until(async () => {
    const chats = await proxyFetch(address + '/api/chats').then(response => response.json())
    return chats.some(chat => chat.id === 'smoke-bridge')
  })
  const archiveBridge = async archived => {
    const response = await proxyFetch(address + '/api/chats/smoke-bridge', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived })
    })
    assert.equal(response.status, 200)
  }
  await archiveBridge(true)
  await post(`/api/chats/${first.id}/messages`, { text: 'Начальная проверка', clientMessageId: 'smoke-seed' })
  await until(async () => {
    const { messages } = await proxyFetch(address + `/api/chats/${first.id}/messages`).then(response => response.json())
    return messages.some(message => message.role === 'assistant')
  })
  const longText = 'Строка для прокрутки.\n'.repeat(180).trimEnd()
  await post(`/api/chats/${first.id}/messages`, { text: longText, clientMessageId: 'smoke-scroll' })
  const linkedUser = await post(`/api/chats/${first.id}/messages`, { text: `Проверка ссылок ${note} https://example.test/notes`,
    clientMessageId: 'linked-user' })
  await post(`/api/chats/${first.id}/messages`, { text: 'Синтетическое уведомление службы',
    clientMessageId: 'linked-script', senderKind: 'script', senderLabel: 'Служба теста', senderSource: note })
  await post(`/api/chats/${first.id}/messages`, { text: 'Синтетическое уведомление чата',
    clientMessageId: 'linked-chat', senderKind: 'chat', senderLabel: 'Чат «Тест»' })
  await until(async () => {
    const { messages } = await proxyFetch(address + `/api/chats/${first.id}/messages`).then(response => response.json())
    return messages.filter(message => message.receipt?.outcome === 'completed').length === 5
  })
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, LANG: process.env.LANG },
    headless: true })
  await t.test('model menu saves failover, locks manual route selections and carries history', async () => {
    const chat = await post('/api/chats', { title: 'Проверка автопереключения' })
    const messagesPath = `/api/chats/${chat.id}/messages`
    const waitCompleted = ticket => until(async () => {
      const { messages } = await proxyFetch(address + messagesPath).then(response => response.json())
      return messages.some(message => message.receipt?.ticket === ticket && message.receipt.outcome === 'completed')
    })
    const before = await post(messagesPath, { text: 'Решение до смены модели', clientMessageId: 'carry-before' })
    await waitCompleted(before.ticket)
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
    try {
      await page.goto(address + '/?chat=' + chat.id)
      await page.getByLabel('Логин', { exact: true }).fill('local')
      await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
      await page.getByRole('button', { name: 'Войти', exact: true }).click()
      const pill = page.locator('.model-pill')
      const model = page.getByRole('dialog', { name: 'Модель, усилие и аккаунт' })
      const autofailover = checked => model.getByRole('checkbox', {
        name: 'Автопереключение при лимите', exact: true, checked
      })
      await pill.tap()
      await autofailover(true).waitFor()
      assert.ok(await autofailover(true).evaluate(input => input.labels[0].getBoundingClientRect().height >= 44))
      await model.getByRole('button', { name: 'Codex', exact: true }).tap()
      const codex = model.getByRole('button', { name: 'fixture-codex', exact: true })
      await codex.tap()
      await model.waitFor({ state: 'hidden' })
      await pill.tap()
      await autofailover(false).waitFor()
      await autofailover(false).tap()
      await autofailover(true).waitFor()
      await model.getByRole('button', { name: 'xhigh', exact: true }).tap()
      await model.getByRole('button', { name: 'xhigh', exact: true, pressed: true }).waitFor()
      await codex.tap()
      await model.waitFor({ state: 'hidden' })
      await pill.tap()
      await autofailover(false).waitFor()
      const current = await proxyFetch(address + '/api/chats/' + chat.id).then(response => response.json())
      assert.equal(current.profileId, 'codex')
      assert.equal(current.model, 'fixture-codex')
      assert.equal(current.effort, 'xhigh')
      assert.equal(current.routerLocked, true)
      const { ticket } = await post(messagesPath, { text: 'Продолжай после смены', clientMessageId: 'carry-after' })
      await waitCompleted(ticket)
      const turns = (await readFile(codexLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      const carriedPrompt = turns.find(frame => frame.method === 'turn/start' &&
        frame.params.input[0].text.endsWith('\n\nТекущее сообщение:\nПродолжай после смены'))?.params.input[0].text ?? ''
      assert.match(carriedPrompt, /user: Решение до смены модели/)
      assert.match(carriedPrompt, /assistant: Ответ: Решение до смены модели/)
    } finally {
      await page.close()
      const deleted = await proxyFetch(address + '/api/chats/' + chat.id, { method: 'DELETE' })
      assert.equal(deleted.status, 200)
    }
  })
  for (const [width, height] of [[390, 844], [800, 860], [1440, 900]]) {
    await t.test(`${width}×${height}`, async () => {
      if (width === 800) {
        for (const word of ['Первый', 'Второй']) {
          await post(`/api/chats/${first.id}/messages`, { text: `wave-question ${word}`,
            clientMessageId: `question-${word}`, senderKind: 'script' })
        }
        await until(async () => {
          const chats = await proxyFetch(address + '/api/chats').then(response => response.json())
          return chats.find(chat => chat.id === first.id).question_count === 2
        })
      }
      if (width !== 390) {
        const seen = await proxyFetch(address + `/api/chats/${first.id}/preferences`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seen: true })
        })
        assert.equal(seen.status, 200)
      }
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: 'light', reducedMotion: 'reduce', hasTouch: width < 1000 })
      await page.addInitScript(mockSpeech)
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      const consoleErrors = []
      page.on('pageerror', error => consoleErrors.push(error.message))
      try {
        await page.goto(address + `/?chat=${first.id}`)
        assert.equal(await page.title(), 'Smart Desk')
        assert.equal(await page.locator('meta[name=apple-mobile-web-app-title]').getAttribute('content'), 'Smart Desk')
        await page.getByRole('heading', { name: 'Вход в аккаунт' }).waitFor()
        await page.getByLabel('Логин', { exact: true }).fill('local')
        await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
        await page.getByRole('button', { name: 'Войти', exact: true }).click()
        await page.getByRole('heading', { name: 'Проверка релиза' }).waitFor()
        const header = page.locator('.chat-header')
        const navigation = page.locator('.feed-window').getByRole('group', { name: 'Навигация и озвучка' })
        await navigation.getByRole('button', { name: 'Предыдущее моё сообщение', exact: true }).waitFor()
        await navigation.getByRole('button', { name: 'Следующее моё сообщение', exact: true }).waitFor()
        assert.equal(await header.evaluate(element => element.scrollWidth <= element.clientWidth), true)
        const feed = page.getByRole('region', { name: 'Лента сообщений' })
        const initialMessage = feed.locator('.msg__text').getByText('Начальная проверка', { exact: true })
        await initialMessage.waitFor()
        const initialArticle = initialMessage.locator('xpath=ancestor::article')
        await initialArticle.locator('.msg__bubble > .msg__status-inline').getByText('Доставлено', { exact: true }).waitFor()
        assert.equal(await initialArticle.locator('.msg__footer .receipt').count(), 0)
        const toolbar = page.locator('.composer__toolbar')
        await navigation.getByRole('button', { name: 'Озвучить с текущего места и ждать новых' }).waitFor()
        const modelPill = toolbar.locator('.model-pill')
        await modelPill.waitFor()
        await toolbar.getByTitle('Модель · 5ч: 88%, Неделя: 65%', { exact: true }).waitFor()
        const quotaTracks = modelPill.locator('.model-pill__quotas > .model-pill__quota')
        assert.deepEqual(await quotaTracks.evaluateAll(tracks => tracks.map(track => [
          track.getBoundingClientRect().height,
          track.getBoundingClientRect().top - track.parentElement.getBoundingClientRect().top,
          track.offsetWidth === track.parentElement.parentElement.clientWidth,
          track.firstElementChild.style.width, track.firstElementChild.style.background
        ])), [[2.5, 0, true, '88%', 'var(--status-ok)'], [2.5, 3.5, true, '65%', 'var(--status-ok)']])
        assert.equal(await page.locator('.model-pill').count(), 1)
        assert.equal(await header.locator('.model-pill').count(), 0)
        assert.equal(await toolbar.getByRole('button', { name: 'Настройки композера' }).count(), 0)
        const toolbarLayout = await toolbar.evaluate(element => {
          const row = element.getBoundingClientRect()
          const controls = [...element.querySelectorAll('button')].map(button => button.getBoundingClientRect())
            .filter(box => box.width > 0)
          const label = element.querySelector('.model-pill__text')
          const extraText = document.createTextNode('Long synthetic model name '.repeat(8))
          label.append(extraText)
          const labelWidth = label.clientWidth
          const labelContentWidth = label.scrollWidth
          extraText.remove()
          return {
            nowrap: getComputedStyle(element).flexWrap === 'nowrap',
            fits: element.scrollWidth <= element.clientWidth &&
              controls.every((box, index) => box.left >= row.left && box.right <= row.right &&
                (!index || box.left >= controls[index - 1].right) &&
                Math.abs(box.top + box.height / 2 - controls[0].top - controls[0].height / 2) <= 1),
            ellipsis: getComputedStyle(label).textOverflow === 'ellipsis',
            labelWidth, labelContentWidth
          }
        })
        assert.ok(toolbarLayout.nowrap && toolbarLayout.fits && toolbarLayout.ellipsis, JSON.stringify(toolbarLayout))
        if (width === 390) assert.ok(toolbarLayout.labelWidth > 0 && toolbarLayout.labelContentWidth > toolbarLayout.labelWidth,
          JSON.stringify(toolbarLayout))
        await page.waitForFunction(() => {
          const feed = document.querySelector('.feed')
          return feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 2
        })
        const jump = page.getByRole('button', { name: /^↓ (ниже:|Вниз)/ })
        await jump.waitFor({ state: 'hidden' })
        await until(async () => {
          const chats = await proxyFetch(address + '/api/chats').then(response => response.json())
          return !chats.find(chat => chat.id === first.id).unread
        })
        if (width === 1440) {
          const topHeight = await header.evaluate(element =>
            document.querySelector('.feed-window').getBoundingClientRect().top - element.getBoundingClientRect().top)
          assert.ok(topHeight <= 48, `Chat top area is ${topHeight}px`)
          t.diagnostic(`Chat top area at 1440×900: ${topHeight}px`)
        }
        assert.equal(await page.locator('.sidebar__footer, .composer button[aria-label*="Отлож"]').count(), 0)
        assert.equal(await page.locator('.composer__textarea').evaluate(text => {
          const box = text.getBoundingClientRect()
          const row = text.parentElement.getBoundingClientRect()
          const expand = text.parentElement.querySelector('.composer__expand').getBoundingClientRect()
          return box.width === row.width && row.width === text.closest('.composer').clientWidth &&
            expand.top === box.top + 6 && expand.right === box.right - 6 && expand.bottom <= box.bottom
        }), true)
        const composerText = page.getByRole('textbox', { name: 'Текст сообщения' })
        const clearText = page.getByRole('button', { name: 'Очистить текст' })
        const quoteButton = page.getByRole('button', { name: '❝ Цитировать', exact: true })
        const source = feed.locator('.msg__text p').filter({ hasText: 'Строка для прокрутки.' }).first()
        const excerpt = longText.split('\n').slice(0, 2).join('\n')
        const selectExcerpt = () => source.evaluate((element, length) => {
          element.scrollIntoView({ block: 'start', behavior: 'instant' })
          const range = document.createRange()
          range.setStart(element.firstChild, 0)
          range.setEnd(element.firstChild, length)
          const selection = window.getSelection()
          selection.removeAllRanges()
          selection.addRange(range)
          return selection.toString()
        }, excerpt.length)
        assert.equal(await selectExcerpt(), excerpt)
        await quoteButton.waitFor()
        assert.ok(await quoteButton.evaluate(button => {
          const box = button.getBoundingClientRect()
          return box.height >= 44 && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
        }))
        await page.evaluate(() => getSelection().removeAllRanges())
        await quoteButton.waitFor({ state: 'hidden' })
        await composerText.fill('Ответ')
        await selectExcerpt()
        if (width < 1000) await quoteButton.tap()
        else await quoteButton.click()
        await quoteButton.waitFor({ state: 'hidden' })
        await page.waitForFunction(() => {
          const input = document.querySelector('.composer__textarea')
          return input === document.activeElement && input.selectionStart === input.value.length &&
            input.selectionEnd === input.value.length && getSelection().isCollapsed
        }, undefined, { timeout: 5000 })
        assert.equal(await composerText.inputValue(), 'Ответ\n\n> Строка для прокрутки.\n> Строка для прокрутки.\n\n')
        await feed.evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }))
        await composerText.fill('Черновик для очистки')
        const savedText = async () => (await (await proxyFetch(address + `/api/chats/${first.id}/draft`)).json()).text
        await until(async () => await savedText() === 'Черновик для очистки')
        await clearText.click()
        assert.equal(await composerText.inputValue(), '')
        assert.ok(await composerText.evaluate(text => text === document.activeElement))
        await clearText.waitFor({ state: 'hidden' })
        await until(async () => await savedText() === '')
        assert.equal(await page.locator('.composer').evaluate(element => {
          const inset = (element.parentElement.getBoundingClientRect().width - element.getBoundingClientRect().width) / 2
          return inset === (innerWidth < 720 ? 8 : 16)
        }), true)
        page.on('console', message => {
          if (message.type() === 'error') consoleErrors.push(message.text() + ' ' + message.location().url.replace(address, ''))
        })
        const sidebar = page.getByRole('complementary', { name: 'Список чатов' })
        const feedChatsBtn = page.locator('.feed-jumps .feed-chats-btn')
        const feedSpeakBtn = page.locator('.feed-jumps .feed-speak-btn')
        if (width === 390) {
          await feedChatsBtn.waitFor({ state: 'visible' })
          assert.equal(await feedChatsBtn.getAttribute('aria-label'), 'Открыть список чатов')
          assert.equal(await feedChatsBtn.getAttribute('title'), 'Список чатов')
          const [chatsBox, speakBox] = await Promise.all([feedChatsBtn.boundingBox(), feedSpeakBtn.boundingBox()])
          assert.ok(chatsBox && chatsBox.width >= 44 && chatsBox.height >= 44,
            `expected >=44x44 touch target for .feed-chats-btn, got ${JSON.stringify(chatsBox)}`)
          assert.ok(speakBox && chatsBox.y + chatsBox.height <= speakBox.y + 1,
            `expected .feed-chats-btn above .feed-speak-btn, got ${JSON.stringify({ chatsBox, speakBox })}`)
          await feedChatsBtn.click()
          await page.locator('.sidebar.is-open').waitFor()
          await page.waitForFunction(() => Boolean(history.state?.cockpitDrawer))
          await page.evaluate(() => history.back())
          await page.locator('.sidebar.is-open').waitFor({ state: 'detached' })
          await feedChatsBtn.click()
          await page.locator('.sidebar.is-open').waitFor()
        } else {
          assert.equal(await feedChatsBtn.isVisible(), false)
        }
        const unfiledChats = sidebar.getByRole('region', { name: 'Без папки', exact: true })
        const releaseGroup = width === 1440
          ? sidebar.getByRole('region', { name: 'Синтетическая папка', exact: true })
          : unfiledChats
        const releaseCard = releaseGroup.locator('.chat-item').filter({ hasText: 'Проверка релиза' })
        const releaseModel = releaseCard.locator('.chat-item__model')
        await releaseModel.waitFor()
        assert.equal(await releaseModel.textContent(), 'fixture-model')
        const sidebarHeader = sidebar.locator('.sidebar__header')
        const searchField = sidebarHeader.getByRole('searchbox', { name: 'Поиск по чатам' })
        await searchField.waitFor()
        const topControls = [searchField, ...['Новый чат', 'Меню'].map(name =>
          sidebarHeader.getByRole('button', { name, exact: true }))]
        const boxes = await Promise.all(topControls.map(control => control.boundingBox()))
        assert.equal(await sidebarHeader.getByRole('button').count(), 2)
        assert.equal(await sidebar.getByText(/Cockpit Lite|Пульт агентов/).count(), 0)
        assert.ok(boxes.every(box => Math.abs(box.y + box.height / 2 - boxes[0].y - boxes[0].height / 2) <= 1))
        assert.ok(boxes[0].x < boxes[1].x && boxes[1].x < boxes[2].x)
        const closeChats = () => page.getByRole('button', { name: 'Закрыть список чатов', exact: true })
          .click({ position: { x: width - 12, y: 30 } })
        assert.equal(await sidebar.locator('.chat-row__handle').count(), 0)
        const reorderMenu = page.getByRole('dialog', { name: 'Меню', exact: true })
        await sidebarHeader.getByRole('button', { name: 'Меню', exact: true }).click()
        await reorderMenu.getByRole('button', { name: 'Перетаскивание чатов', exact: true, pressed: false }).click()
        await reorderMenu.waitFor({ state: 'hidden' })
        if (width === 390 || width === 800) {
          const handle = sidebar.locator('.chat-row__handle').first()
          assert.equal(await handle.evaluate(element => getComputedStyle(element).display), 'none')
          assert.equal(await handle.evaluate(element => element.nextElementSibling.offsetLeft), 0)
        }
        if (width === 390) {
          const pin = async pinned => {
            const response = await proxyFetch(address + '/api/chats/' + notesChat.id, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned })
            })
            assert.equal(response.status, 200)
            assert.equal((await response.json()).pinned, pinned)
          }
          const refreshed = page.waitForResponse(async response => response.url() === address + '/api/chats' &&
            response.ok() && (await response.json()).some(chat => chat.id === notesChat.id && chat.pinned))
          await pin(true)
          await refreshed
          const pinnedCard = sidebar.locator('.chat-item').filter({ hasText: 'Заметки' })
          await pinnedCard.waitFor()
          assert.doesNotMatch(await pinnedCard.innerText(), /📎/)
          await pin(false)
          await sidebar.locator('.chat-item').first().waitFor()
          assert.equal(await sidebar.locator('.chat-list').evaluate(list =>
            list.getBoundingClientRect().bottom === list.closest('.sidebar').getBoundingClientRect().bottom), true)
          assert.equal(await sidebar.locator('.chat-item').first().evaluate(element =>
            element.children.length === 2 && element.offsetHeight >= 44 && element.offsetHeight <= 48), true)
          await sidebar.getByRole('button', { name: 'Меню', exact: true }).click()
          await page.getByRole('dialog', { name: 'Меню' }).getByRole('button', { name: 'Пользователи' }).click()
          const accounts = page.getByRole('dialog', { name: 'Пользователи' })
          await accounts.getByLabel('Логин', { exact: true }).fill('smoke-viewer')
          await accounts.getByLabel('Имя в чате').fill('Читатель теста')
          await accounts.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
          await accounts.getByLabel('Уровень доступа').selectOption('viewer')
          await accounts.getByLabel('Все чаты', { exact: true }).uncheck()
          await accounts.getByLabel('Проверка релиза', { exact: true }).check()
          await accounts.getByRole('button', { name: 'Создать пользователя' }).click()
          await accounts.getByText('Читатель теста', { exact: true }).waitFor()
          assert.equal(await accounts.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth), true)
          await accounts.getByRole('button', { name: 'Закрыть' }).click()
          await closeChats()
          const viewer = await browser.newPage({ viewport: { width, height }, hasTouch: true })
          try {
            await viewer.goto(address)
            await viewer.getByLabel('Логин', { exact: true }).fill('smoke-viewer')
            await viewer.getByLabel('Пароль', { exact: true }).fill('wrong fixture password')
            await viewer.getByRole('button', { name: 'Войти' }).click()
            await viewer.getByRole('alert').getByText('Неверный логин или пароль').waitFor()
            await viewer.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
            await viewer.getByRole('button', { name: 'Войти' }).click()
            await viewer.getByText('Режим только просмотра').waitFor()
            await viewer.getByRole('heading', { name: 'Проверка релиза' }).waitFor()
            await viewer.locator('.msg--user .msg__author').getByText('Оператор теста', { exact: true }).last().waitFor()
            assert.equal(await viewer.getByRole('button', { name: 'Отправить сообщение' }).count(), 0)
            await viewer.locator('.thumb-chats-btn').click()
            await viewer.getByRole('button', { name: 'Меню', exact: true }).click()
            assert.equal(await viewer.getByRole('button', { name: /Заметки/ }).count(), 0)
            assert.equal(await viewer.getByRole('button', { name: 'Пользователи' }).count(), 0)
            assert.equal(await viewer.getByRole('button', { name: 'Массовая смена модели' }).count(), 0)
            await viewer.getByRole('button', { name: 'Сменить аккаунт' }).click()
            await viewer.getByRole('heading', { name: 'Вход в аккаунт' }).waitFor()
          } finally { await viewer.close() }
          await page.bringToFront()
        }
        const model = page.getByRole('dialog', { name: 'Модель, усилие и аккаунт' })
        const openModel = () => modelPill.click()
        async function verifyModelLayout() {
          await openModel()
          await model.getByTitle('5ч · Осталось 88%', { exact: true }).waitFor()
          await model.getByRole('progressbar', { name: 'Неделя' }).first().waitFor()
          await model.getByRole('checkbox', { name: 'Перенести контекст' }).waitFor()
          const layout = await model.evaluate(dialog => {
            const rect = dialog.getBoundingClientRect()
            const groups = dialog.querySelector('.model-dialog__groups')
            const list = groups.getBoundingClientRect()
            const visibleAccounts = [...groups.querySelectorAll('.account-panel')].filter(panel => {
              const box = panel.getBoundingClientRect()
              return box.top >= list.top && box.bottom <= list.bottom
            }).length
            const bars = [...dialog.querySelectorAll('.quota-window__fill')]
            return { visibleAccounts, scrollTop: groups.scrollTop, rect: rect.toJSON(),
              viewport: [innerWidth, innerHeight, document.documentElement.scrollWidth],
              widths: [dialog.scrollWidth, dialog.clientWidth, groups.scrollWidth, groups.clientWidth],
              headerHeight: dialog.querySelector('.wave-dialog__header').offsetHeight,
              footerHeight: dialog.querySelector('.model-dialog__footer').offsetHeight,
              fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
                document.documentElement.scrollWidth <= innerWidth &&
                dialog.scrollWidth <= dialog.clientWidth && groups.scrollWidth <= groups.clientWidth,
              quota: bars.some(bar => bar.style.width === '88%' && bar.offsetHeight === 4 &&
                getComputedStyle(bar).backgroundColor !== 'rgba(0, 0, 0, 0)') }
          })
          assert.ok(layout.fits && layout.quota, JSON.stringify(layout))
          assert.equal(layout.headerHeight, 38)
          assert.equal(layout.footerHeight, 39)
          if (width === 1440) {
            assert.equal(layout.scrollTop, 0)
            assert.ok(layout.visibleAccounts >= 3, JSON.stringify(layout))
            t.diagnostic(`Model picker at 1440×900: ${layout.visibleAccounts} full accounts visible`)
          }
          await model.getByRole('button', { name: 'Закрыть', exact: true }).click()
        }
        await verifyModelLayout()
        if (width === 390) {
          await until(async () => {
            const chats = await proxyFetch(address + '/api/chats').then(response => response.json())
            return chats.find(chat => chat.id === first.id)?.unread_count === 0
          })
        }
        const longMessage = feed.locator('article.msg--user').filter({ hasText: 'Строка для прокрутки.' })
        const body = longMessage.locator('.msg__body')
        const expand = longMessage.getByRole('button', { name: 'Развернуть', exact: true })
        const collapse = longMessage.getByRole('button', { name: 'Свернуть', exact: true })
        const assertCollapsed = async () => {
          await expand.waitFor()
          assert.equal(await expand.getAttribute('aria-expanded'), 'false')
          assert.ok(await body.evaluate(element => element.clientHeight === 720 &&
            element.scrollHeight > 1100 && getComputedStyle(element).maskImage.startsWith('linear-gradient')))
        }
        await assertCollapsed()
        assert.ok((await expand.boundingBox()).height >= 44)
        assert.equal(await initialMessage.locator('xpath=ancestor::article').getByRole('button', { name: 'Развернуть', exact: true }).count(), 0)
        await expand.click()
        await collapse.waitFor()
        assert.equal(await collapse.getAttribute('aria-expanded'), 'true')
        assert.ok(await body.evaluate(element => element.clientHeight > 1100 && element.clientHeight === element.scrollHeight))
        assert.equal(await body.locator('p').textContent(), longText)
        const composer = page.getByRole('textbox', { name: 'Текст сообщения' })
        await composer.fill('Проверка перерисовки')
        await collapse.waitFor()
        await composer.fill('')
        await feed.evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }))
        await jump.waitFor({ state: 'hidden' })
        await feed.evaluate(element => element.scrollTo({ top: 0, behavior: 'instant' }))
        const { total } = await proxyFetch(address + `/api/chats/${first.id}/messages`).then(response => response.json())
        await page.waitForFunction(total => {
          const feed = document.querySelector('.feed')
          const pill = document.querySelector('.jump-bottom')
          const bottom = feed.getBoundingClientRect().bottom - 12
          const below = [...feed.querySelectorAll('[data-msg-id]')].filter(card => card.getBoundingClientRect().top > bottom).length
          return below > 0 && pill?.dataset.below === String(below) && pill.dataset.progress === '0' &&
            pill.firstElementChild.textContent === `↓ ниже: ${below} / ${total}`
        }, total)
        const feedBox = await feed.boundingBox()
        const jumpBox = await jump.boundingBox()
        assert.ok(jumpBox.x >= feedBox.x && jumpBox.x + jumpBox.width <= width)
        assert.equal(feedBox.x + feedBox.width - (jumpBox.x + jumpBox.width), 16)
        assert.ok(jumpBox.width <= feedBox.width - 32 && jumpBox.height >= 44)
        await feed.evaluate(element => element.scrollTo({ top: (element.scrollHeight - element.clientHeight) / 2, behavior: 'instant' }))
        await page.waitForFunction(() => {
          const pill = document.querySelector('.jump-bottom')
          const fill = pill?.querySelector('.jump-bottom__fill')
          return fill && Math.abs(Number(pill.dataset.progress) - 50) < 1 &&
            /^inset\(0px [45]\d(?:\.\d+)?% 0px 0px\)$/.test(getComputedStyle(fill).clipPath)
        })
        await jump.click()
        await jump.waitFor({ state: 'hidden' })
        assert.ok(await feed.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop <= 2))
        await collapse.click()
        await assertCollapsed()
        async function editor() {
          await page.getByRole('button', { name: 'Развернуть редактор' }).click()
          const full = page.getByRole('dialog', { name: 'Редактор сообщения' })
          const text = full.getByRole('textbox')
          await text.fill('Строка 1')
          await text.press('Enter')
          await text.press('End')
          await text.type('Строка 2')
          assert.equal(await text.inputValue(), 'Строка 1\nСтрока 2')
          assert.equal(await full.evaluate(element => element.scrollWidth <= innerWidth &&
            element.getBoundingClientRect().height >= innerHeight - 2), true)
          await text.press('Escape')
          await full.waitFor({ state: 'hidden' })
          assert.equal(await composer.inputValue(), 'Строка 1\nСтрока 2')
          await composer.fill('')
        }
        await editor()
        await composer.fill(`Расписание ${width}`)
        await page.getByRole('button', { name: 'Управление чатом', exact: true }).click()
        await page.getByRole('dialog', { name: 'Управление чатом' }).getByRole('button', { name: 'Отложенная отправка' }).click()
        const schedule = page.getByRole('dialog', { name: 'Отложенная отправка' })
        const date = schedule.getByLabel('Дата и время устройства')
        await schedule.getByRole('button', { name: '+15 мин', exact: true }).click()
        const soon = await date.inputValue()
        await schedule.getByRole('button', { name: '+1 ч', exact: true }).click()
        assert.ok(new Date(await date.inputValue()) > new Date(soon))
        await schedule.getByRole('button', { name: 'Завтра 09:00', exact: true }).click()
        assert.match(await date.inputValue(), /T09:00$/)
        await schedule.getByRole('button', { name: 'Запланировать сообщение' }).click()
        await schedule.getByText(`Расписание ${width}`, { exact: true }).waitFor()
        assert.equal(await composer.inputValue(), '')
        assert.equal(await schedule.evaluate(element => element.scrollWidth <= element.clientWidth), true)
        await schedule.getByRole('button', { name: 'Отменить запланированное сообщение' }).click()
        await schedule.getByText(`Расписание ${width}`, { exact: true }).waitFor({ state: 'hidden' })
        await schedule.getByRole('button', { name: 'Закрыть расписание' }).click()
        await schedule.waitFor({ state: 'hidden' })
        if (width >= 720) {
          const sidebar = page.getByRole('complementary', { name: 'Список чатов' })
          const separator = page.getByRole('separator', { name: 'Ширина списка чатов' })
          const before = (await sidebar.boundingBox()).width
          const box = await separator.boundingBox()
          await page.mouse.move(box.x + box.width / 2, box.y + 100)
          await page.mouse.down()
          await page.mouse.move(box.x + box.width / 2 + 60, box.y + 100)
          await page.waitForFunction(expected => document.getElementById('chat-sidebar').offsetWidth === expected, before + 60)
          await page.mouse.up()
          assert.equal((await sidebar.boundingBox()).width, before + 60)
          await page.getByRole('button', { name: 'Свернуть список чатов' }).click()
          await sidebar.waitFor({ state: 'hidden' })
          await page.reload()
          await page.getByRole('heading', { name: 'Проверка релиза' }).waitFor()
          const showSidebar = page.getByRole('button', { name: 'Показать список чатов' })
          await showSidebar.waitFor()
          await sidebar.waitFor({ state: 'hidden' })
          assert.equal(await showSidebar.getAttribute('aria-expanded'), 'false')
          await feedChatsBtn.waitFor({ state: 'visible' })
          assert.equal((await feed.boundingBox()).width, width)
          assert.equal(await feed.evaluate(element => getComputedStyle(element.querySelector('.feed__inner')).maxWidth), 'none')
          if (width === 800) {
            await page.setViewportSize({ width: 720, height })
            assert.equal((await feed.boundingBox()).width, 720)
            await feedChatsBtn.click()
            await sidebar.waitFor()
            assert.equal(await feedChatsBtn.isVisible(), false)
            await page.getByRole('button', { name: 'Свернуть список чатов' }).click()
            await feedChatsBtn.waitFor({ state: 'visible' })
            await page.setViewportSize({ width, height })
          }
          await showSidebar.click()
          await sidebar.waitFor()
          assert.equal(await feedChatsBtn.isVisible(), false)
          await page.reload()
          await page.getByRole('heading', { name: 'Проверка релиза' }).waitFor()
          assert.equal((await sidebar.boundingBox()).width, before + 60)
          await separator.press('End')
          await page.waitForFunction(() => document.getElementById('chat-sidebar').offsetWidth === 480)
          assert.equal(await page.evaluate(() => document.querySelector('.app-shell').scrollWidth <= innerWidth), true)
          await separator.press('Home')
          await page.waitForFunction(() => document.getElementById('chat-sidebar').offsetWidth === 136)
          assert.equal(await releaseModel.evaluate(element => getComputedStyle(element).display), 'none')
        }
        await page.getByRole('button', { name: 'Заполненность контекста' }).click()
        await page.getByRole('dialog', { name: 'Информация о контексте' }).waitFor()
        await page.getByText('300 токенов / 1').waitFor()
        await page.getByRole('button', { name: 'Закрыть контекст' }).click()
        const delegatesButton = header.getByRole('button', { name: 'Делегаты и цель', exact: true })
        assert.equal(await delegatesButton.count(), 1)
        assert.equal(await header.getByRole('button', { name: /детали чата/i }).count(), 0)
        await delegatesButton.click()
        await page.getByRole('tab', { name: 'Цель' }).click()
        if (width === 390) {
          await page.getByRole('textbox', { name: 'Текст цели' }).fill('Синтетическая цель')
          await page.getByRole('button', { name: 'Сохранить цель' }).click()
          await page.getByText('/goal · Активна').waitFor()
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
        await page.getByRole('button', { name: 'Закрыть панель деталей' }).click()
        if (width === 390) {
          const mobileFolder = await post('/api/folders', { name: 'Папка для телефона' })
          const scrollingChats = await Promise.all(Array.from({ length: 24 }, (_, index) =>
            post('/api/chats', { title: `Чат для прокрутки ${index}` })))
          await page.reload()
          await page.getByRole('heading', { name: 'Проверка релиза' }).waitFor()
          const menu = page.getByRole('dialog', { name: 'Управление чатом' })
          await page.getByRole('button', { name: 'Управление чатом', exact: true }).tap()
          await menu.getByRole('button', { name: 'Назначить папку' }).tap()
          await menu.getByRole('combobox', { name: 'Папка чата' }).selectOption(mobileFolder.id)
          await menu.getByRole('combobox', { name: 'Папка чата' }).waitFor({ state: 'hidden' })
          await menu.getByRole('button', { name: 'Закрыть', exact: true }).tap()
          await page.locator('.thumb-chats-btn').click()
          const mobileGroup = page.getByRole('region', { name: 'Папка для телефона' })
          const movedCard = mobileGroup.locator('.chat-item').filter({ hasText: 'Проверка релиза' })
          await movedCard.waitFor()
          await mobileGroup.getByTitle('Перетащить чат').waitFor({ state: 'hidden' })
          await mobileGroup.getByRole('button', { name: 'Папка для телефона · 1' }).tap()
          await movedCard.waitFor({ state: 'hidden' })
          await unfiledChats.locator('.chat-item').filter({ hasText: 'Заметки' }).waitFor()
          const list = page.locator('.chat-list')
          await list.evaluate(element => { element.scrollTop = 0 })
          assert.ok(await list.evaluate(element => element.scrollHeight > element.clientHeight &&
            element.scrollWidth <= element.clientWidth))
          const listBox = await list.boundingBox()
          const touch = await page.context().newCDPSession(page)
          const x = Math.round(listBox.x + listBox.width / 2)
          const y = Math.round(listBox.y + listBox.height - 44)
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
          for (let distance = 40; distance <= 200; distance += 40) {
            await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance }] })
          }
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await page.waitForFunction(() => document.querySelector('.chat-list').scrollTop > 0)
          await touch.detach()
          await closeChats()
          assert.ok((await proxyFetch(address + '/api/folders/' + mobileFolder.id, { method: 'DELETE' })).ok)
          for (const chat of scrollingChats) {
            assert.ok((await proxyFetch(address + '/api/chats/' + chat.id, { method: 'DELETE' })).ok)
          }
          const input = page.getByRole('textbox', { name: 'Текст сообщения' })
          await input.fill('Черновик на телефоне')
          await until(async () => {
            const response = await proxyFetch(address + `/api/chats/${first.id}/draft`)
            return (await response.json()).text === 'Черновик на телефоне'
          })
          await page.reload()
          await page.waitForFunction(() => document.querySelector('textarea.composer__textarea')?.value === 'Черновик на телефоне')
          await page.setViewportSize({ width: 800, height: 860 })
          assert.equal(await input.inputValue(), 'Черновик на телефоне')
          await page.setViewportSize({ width, height })
          await initialMessage.locator('xpath=ancestor::article')
            .getByRole('button', { name: 'Ответить' }).click()
          await page.getByText('Ответ на сообщение').waitFor()
          const pastePreviewImage = () => input.evaluate((element, bytes) => {
            const clipboardData = new DataTransfer()
            clipboardData.items.add(new File([new Uint8Array(bytes)], 'preview.png', { type: 'image/png' }))
            element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
          }, [...png])
          await pastePreviewImage()
          await page.getByAltText('Прикреплённое изображение').waitFor()
          const composerAttach = page.locator('.composer-attach')
          await composerAttach.getByRole('button', { name: 'Открыть изображение' }).click()
          const composerLightbox = page.getByRole('dialog', { name: 'Просмотр изображения' })
          await composerLightbox.waitFor()
          assert.match(await composerLightbox.locator('img').getAttribute('src') ?? '', /^\/api\/attachments\/.+\.png$/)
          await page.keyboard.press('Escape')
          await composerLightbox.waitFor({ state: 'hidden' })
          await composerAttach.getByRole('button', { name: 'Удалить вложение' }).click()
          await composerAttach.waitFor({ state: 'detached' })
          assert.equal(await composerLightbox.count(), 0)
          await pastePreviewImage()
          await page.getByAltText('Прикреплённое изображение').waitFor()
          await input.fill('slow smoke')
          await page.getByRole('button', { name: 'Отправить сообщение' }).click()
          const directProgress = page.locator('.live-progress')
          await directProgress.getByRole('button', { name: 'Остановить текущий ход' }).waitFor()
          const slowStatus = feed.locator('.msg--user').filter({ hasText: 'slow smoke' })
            .locator('.msg__bubble > .msg__status-inline')
          await slowStatus.getByText('Получено движком', { exact: true }).waitFor()
          await directProgress.getByRole('status').getByText('Выполняет команду: npm run build').waitFor()
          assert.deepEqual(await directProgress.evaluate(element => {
            const progress = element.getBoundingClientRect()
            const composer = element.closest('.main-area').querySelector('.composer').getBoundingClientRect()
            return [progress.left - composer.left, progress.right - composer.right]
          }), [0, 0])
          await directProgress.getByText('Ход 2 ·').waitFor()
          await directProgress.getByRole('progressbar', { name: 'Прогноз выполнения хода' }).waitFor()
          const imageReply = page.getByText(/^Изображение прочитано/)
          const answer = feed.locator('article.msg--assistant:not(.msg--streaming)').filter({ has: imageReply })
          await answer.waitFor()
          assert.equal(await answer.locator('.agent-steps').count(), 0)
          await slowStatus.getByText('Доставлено', { exact: true }).waitFor()
          await page.getByRole('button', { name: 'Открыть изображение' }).last().click()
          const lightbox = page.getByRole('dialog', { name: 'Просмотр изображения' })
          await lightbox.waitFor()
          await page.keyboard.press('Escape')
          await lightbox.waitFor({ state: 'hidden' })
          await page.getByRole('button', { name: /Цитата Начальная проверка/ }).click()
          await page.locator('.msg.is-highlighted').waitFor()
        }
        if (width === 800) {
          const latestQuestion = feed.locator('article').filter({ hasText: '❓ Нужен ваш ответ: Второй' })
          const olderQuestion = feed.locator('article').filter({ hasText: '❓ Нужен ваш ответ: Первый' })
          await feed.locator('.msg--script .msg__author').getByText('🤖 Служба теста').waitFor()
          await feed.locator('.msg--chat .msg__author').getByText('✉️ Чат «Тест»').waitFor()
          await feed.evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }))
          await page.getByRole('button', { name: 'Предыдущее моё сообщение' }).click()
          await feed.locator('article.msg--user.is-highlighted').last().waitFor()
          const human = feed.locator(`#msg-${linkedUser.messageId}`)
          assert.equal(await human.getByRole('link', { name: note, exact: true }).getAttribute('href'), noteUrl)
          assert.equal(await human.getByRole('link', { name: 'https://example.test/notes' }).getAttribute('href'), 'https://example.test/notes')
          await feed.evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }))
          const mode = page.getByRole('button', { name: 'Вопросы агента: 2' })
          assert.equal(await mode.getAttribute('aria-pressed'), 'false')
          await mode.click()
          assert.equal(await mode.getAttribute('aria-pressed'), 'true')
          await page.getByRole('button', { name: 'Предыдущий вопрос' }).click()
          await latestQuestion.locator('xpath=self::*[contains(@class,"is-highlighted")]').waitFor()
          await page.getByRole('button', { name: 'Предыдущий вопрос' }).click()
          await olderQuestion.locator('xpath=self::*[contains(@class,"is-highlighted")]').waitFor()
          await page.getByRole('button', { name: 'Следующий вопрос' }).click()
          const fileChip = latestQuestion.locator('p > .file-reference').filter({ has: page.getByRole('link', { name: 'notes.md', exact: true }) })
          const fileLink = fileChip.getByRole('link', { name: 'notes.md', exact: true })
          assert.equal(await fileLink.getAttribute('href'), noteUrl)
          assert.equal(await fileLink.getAttribute('target'), '_blank')
          assert.equal(await latestQuestion.getByRole('link', { name: note, exact: true }).getAttribute('href'), noteUrl)
          const download = page.waitForEvent('download')
          await fileChip.getByRole('link', { name: 'Скачать файл' }).click()
          assert.equal((await download).suggestedFilename(), 'notes.md')
          const [preview] = await Promise.all([page.waitForEvent('popup'), fileLink.click()])
          await preview.locator('pre').getByText('Synthetic preview').waitFor()
          await preview.close()
          assert.equal(await fileLink.getAttribute('title'), note)
          assert.equal(await fileChip.evaluate(element => getComputedStyle(element).display), 'inline-flex')
          assert.equal(await fileChip.evaluate(element => element.parentElement.textContent), 'См. notes.md⬇ с заметками.')
          await fileChip.getByRole('button', { name: 'Копировать путь' }).click()
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), note)
          assert.equal(await latestQuestion.locator('.agent-steps').count(), 0)
          await latestQuestion.locator('.code-block').getByRole('button', { name: 'Копировать', exact: true }).click()
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'fixture output')
          await latestQuestion.getByRole('button', { name: 'Копировать ссылку', exact: true }).click()
          const link = await page.evaluate(() => navigator.clipboard.readText())
          assert.equal(new URL(link).searchParams.get('chat'), first.id)
          assert.equal(new URL(link).hash, '#' + await latestQuestion.getAttribute('id'))
          await mode.click()
          assert.equal(await mode.getAttribute('aria-pressed'), 'false')
          await page.goto(link)
          await latestQuestion.locator('xpath=self::*[contains(@class,"is-highlighted")]').waitFor()
          await mode.click()
          await feed.evaluate(element => element.scrollTo({ top: 0, behavior: 'instant' }))
          await post(`/api/chats/${first.id}/messages`, { text: 'Проверка прочтения', clientMessageId: 'seen-smoke' })
          await mode.waitFor({ state: 'hidden' })
          await page.getByRole('button', { name: 'Предыдущее моё сообщение' }).waitFor()
          await releaseCard.waitFor()
          assert.equal(await releaseCard.locator('.question-badge').count(), 0)
          const markRead = page.getByRole('button', { name: /Прочитано/ })
          await markRead.waitFor()
          assert.ok(await header.evaluate(element => element.scrollWidth <= element.clientWidth))
          await page.setViewportSize({ width: 390, height: 844 })
          assert.ok(await markRead.isVisible())
          assert.ok(await header.evaluate(element => element.scrollWidth <= element.clientWidth &&
            document.documentElement.scrollWidth <= innerWidth))
          await page.setViewportSize({ width, height })
          await page.waitForTimeout(400)
          assert.ok(await markRead.isVisible(), 'Older history should stay unread')
          await jump.click()
          await markRead.waitFor({ state: 'hidden' })

          assert.equal(await page.locator('#chat-sidebar .folder-bar').count(), 0)
          assert.equal(await page.getByText('+ Папка', { exact: true }).count(), 0)
          await page.getByRole('button', { name: 'Меню', exact: true }).click()
          await page.getByRole('button', { name: 'Новая папка' }).click()
          const folders = page.getByRole('dialog', { name: 'Папки чатов' })
          await folders.getByRole('textbox', { name: 'Название папки' }).fill('Синтетическая папка')
          await folders.getByRole('button', { name: 'Создать папку' }).click()
          await folders.getByText('Синтетическая папка', { exact: true }).waitFor()
          await folders.getByRole('button', { name: 'Закрыть', exact: true }).click()
          await page.getByRole('button', { name: 'Управление чатом', exact: true }).click()
          const chatDialog = page.getByRole('dialog', { name: 'Управление чатом' })
          await chatDialog.getByRole('button', { name: 'Поставить замок маршрута' }).click()
          await chatDialog.getByRole('button', { name: 'Снять замок маршрута' }).waitFor()
          await chatDialog.getByRole('button', { name: 'Назначить папку' }).click()
          await chatDialog.getByRole('combobox', { name: 'Папка чата' }).selectOption({ label: 'Синтетическая папка' })
          await page.keyboard.press('Escape')
          await chatDialog.waitFor({ state: 'hidden' })
          await header.getByRole('button', { name: 'Копировать ссылку на чат', exact: true }).click()
          const chatLink = new URL(await page.evaluate(() => navigator.clipboard.readText()))
          assert.equal(chatLink.searchParams.get('chat'), first.id)
          assert.equal(chatLink.hash, '')
          await page.getByRole('button', { name: 'Меню', exact: true }).click()
          await page.getByRole('dialog', { name: 'Меню' }).getByRole('button', { name: 'Массовая смена модели' }).click()
          const bulk = page.getByRole('dialog', { name: 'Массовая смена модели' })
          assert.equal(await bulk.getByRole('checkbox', { name: /Проверка релиза/ }).isDisabled(), true)
          const notesCheckbox = bulk.getByRole('checkbox', { name: 'Заметки' })
          assert.equal(await notesCheckbox.isChecked(), true)
          await notesCheckbox.uncheck()
          await bulk.getByText('Чаты (0)', { exact: true }).waitFor()
          await bulk.getByRole('button', { name: 'Выбрать все' }).click()
          await bulk.getByText('Чаты (1)', { exact: true }).waitFor()
          assert.equal(await notesCheckbox.isChecked(), true)
          await bulk.getByRole('button', { name: 'Снять все' }).click()
          await bulk.getByText('Чаты (0)', { exact: true }).waitFor()
          assert.equal(await notesCheckbox.isChecked(), false)
          await notesCheckbox.check()
          await bulk.getByRole('combobox', { name: 'Профиль и модель' })
            .selectOption({ label: 'Синтетический профиль · fixture-codex' })
          await bulk.getByRole('button', { name: 'Применить к выбранным чатам' }).click()
          await bulk.waitFor({ state: 'hidden' })
          await page.getByText(/Переключено: 1/).waitFor()
          const queue = page.getByRole('region', { name: 'Очередь сообщений' })
          assert.equal(await queue.count(), 0)
          await post(`/api/chats/${first.id}/queue/pause`, { paused: true })
          await queue.waitFor({ state: 'hidden' })
          await page.getByRole('button', { name: 'Срочно', exact: true }).click()
          await composer.fill('Текст в очереди')
          await composer.press('Control+Enter')
          await queue.getByText('⚡ Текст в очереди').waitFor()
          await queue.getByText('Очередь (1) · На паузе').waitFor()
          await queue.getByRole('button', { name: 'Редактировать ожидающее сообщение' }).click()
          const edit = page.getByRole('dialog', { name: 'Редактировать ожидающее сообщение' })
          await edit.getByRole('textbox').fill('Новый текст')
          await edit.getByRole('button', { name: 'Сохранить', exact: true }).click()
          await queue.getByText('⚡ Новый текст').waitFor()
          await queue.getByRole('button', { name: 'Отменить ожидающее сообщение' }).click()
          await queue.waitFor({ state: 'detached' })
          await page.getByRole('button', { name: 'Управление чатом', exact: true }).click()
          await page.getByRole('button', { name: 'Возобновить очередь' }).click()

          await page.locator('input[type=file]').setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') })
          await page.locator('.composer-attach').getByText('fixture.txt').waitFor()
          await page.getByRole('button', { name: 'Отправить сообщение' }).click()
          await feed.getByRole('link', { name: 'fixture.txt' }).waitFor()
          await feed.locator('article:not(.msg--streaming)').getByText('Документ прочитан: fixture').waitFor()
        }
        if (width === 390) await page.locator('.thumb-chats-btn').click()
        const menuTrigger = page.getByRole('button', { name: 'Меню', exact: true })
        await menuTrigger.click()
        const menu = page.getByRole('dialog', { name: 'Меню' })
        const themes = menu.getByRole('group', { name: 'Тема оформления' })
        for (const [label, mode] of [['Светлая', 'light'], ['Авто', 'auto'], ['Тёмная', 'dark']]) {
          await themes.getByRole('button', { name: label }).click()
          await page.locator(`html[data-theme=${mode}]`).waitFor()
          assert.equal(await themes.getByRole('button', { name: label }).getAttribute('aria-pressed'), 'true')
        }
        await page.keyboard.press('Escape')
        await menu.waitFor({ state: 'hidden' })
        await menuTrigger.click()
        await menu.getByRole('button', { name: 'Озвучка (TTS)' }).click()
        const speechSettings = page.getByRole('dialog', { name: 'Озвучка (TTS)' })
        await speechSettings.getByRole('radio', { name: /Браузер/ }).waitFor()
        assert.ok(await speechSettings.getByRole('radio', { name: /Браузер/ }).isChecked())
        assert.ok(await speechSettings.evaluate(element => element.scrollWidth <= element.clientWidth))
        if (width === 1440) {
          await speechSettings.getByText('Добавить сервис озвучки').click()
          await speechSettings.getByLabel('Тип', { exact: true }).selectOption('openai-compat')
          await speechSettings.getByLabel('Название', { exact: true }).fill('Синтетический голос')
          await speechSettings.getByLabel('API-ключ', { exact: true }).fill('synthetic-tts-key')
          await speechSettings.getByLabel('URL API', { exact: true }).fill('https://example.test/v1')
          await speechSettings.getByRole('button', { name: 'Сохранить', exact: true }).click()
          const provider = speechSettings.locator('.tts-provider').filter({ hasText: 'Синтетический голос' })
          await provider.getByText('OpenAI API · Ключ настроен', { exact: true }).waitFor()
          await provider.getByRole('button', { name: 'Изменить', exact: true }).click()
          assert.equal(await provider.getByLabel('API-ключ', { exact: true }).inputValue(), '')
          await provider.getByRole('button', { name: 'Удалить', exact: true }).click()
          await provider.waitFor({ state: 'hidden' })
        }
        await speechSettings.getByLabel('Скорость', { exact: true }).selectOption('1.25')
        await speechSettings.getByRole('button', { name: 'Проверить голос' }).click()
        await speechSettings.getByText('Читает…').waitFor()
        assert.deepEqual(await page.evaluate(() => window.ttsCalls[0]),
          { text: 'Здравствуйте! Так звучит голос в Smart Desk.', rate: 1.25 })
        await speechSettings.getByRole('button', { name: 'Остановить озвучку', exact: true }).click()
        await speechSettings.getByRole('button', { name: 'Закрыть', exact: true }).click()
        if (width === 390) await closeChats()
        const speak = feed.getByRole('button', { name: 'Озвучить сообщение', exact: true }).last()
        await speak.click()
        const player = page.locator('.tts-player')
        await player.getByText('Читает…').waitFor()
        await player.getByRole('button', { name: 'Пауза', exact: true }).click()
        await player.getByRole('button', { name: 'Продолжить', exact: true }).click()
        await player.getByLabel('Скорость мини-плеера').selectOption('1.5')
        assert.equal(await page.evaluate(() => window.ttsCalls.at(-1).rate), 1.5)
        const stopMessage = feed.getByRole('button', { name: 'Остановить озвучку сообщения', exact: true })
        await stopMessage.click()
        await player.waitFor({ state: 'hidden' })
        await page.locator('html[data-theme=dark]').waitFor()
        await assertCollapsed()
        await editor()
        await verifyModelLayout()
        if (width === 1440) {
          const project = page.getByRole('region', { name: 'Синтетическая папка' })
          const unfiled = page.getByRole('region', { name: 'Без папки' })
          const notes = scope => scope.getByRole('listitem').filter({ hasText: 'Заметки' })
          const releaseRow = project.getByRole('listitem').filter({ hasText: 'Проверка релиза' })
          const notesHandle = scope => notes(scope).getByTitle('Перетащить чат')
          await releaseRow.waitFor()
          await notesHandle(unfiled).dragTo(releaseRow, { targetPosition: { x: 45, y: 8 } })
          await notes(project).waitFor()
          const order = () => project.locator('.chat-item__title').allTextContents()
          assert.deepEqual(await order(), ['Заметки', 'Проверка релиза'])
          const row = await releaseRow.boundingBox()
          await notesHandle(project).dragTo(releaseRow, { targetPosition: { x: 45, y: row.height - 8 } })
          await page.waitForFunction(() => document.querySelector('.chat-group[aria-label="Синтетическая папка"] .chat-item__title')
            ?.textContent === 'Проверка релиза')
          await project.getByRole('button', { name: /Синтетическая папка · 2/ }).click()
          await releaseRow.waitFor({ state: 'hidden' })
          await page.reload()
          const heading = project.getByRole('button', { name: /Синтетическая папка · 2/ })
          await heading.waitFor()
          assert.equal(await heading.getAttribute('aria-expanded'), 'false')
          await heading.click()
          assert.deepEqual(await order(), ['Проверка релиза', 'Заметки'])
          await notesHandle(project).dragTo(unfiled.getByRole('button', { name: /Без папки · 0/ }))
          await notes(unfiled).waitFor()
          assert.equal(await notes(project).count(), 0)

          await openModel()
          for (const [name, remaining] of [['5ч', 88], ['Неделя', 65], ['5ч', 72], ['Неделя', 38]]) {
            await model.getByTitle(`${name} · Осталось ${remaining}%`, { exact: true }).waitFor()
          }
          const drivers = model.getByRole('group', { name: 'Движок модели' })
          await drivers.getByRole('button', { name: 'Codex' }).click()
          await model.getByTitle('5ч · Осталось 88%', { exact: true }).waitFor({ state: 'hidden' })
          await model.getByRole('button', { name: /^fixture-codex/ }).click()
          await model.waitFor({ state: 'hidden' })
          await header.getByTitle('Проверка релиза · Codex · Синтетический профиль', { exact: true }).waitFor()
          await openModel()
          await model.getByRole('button', { name: 'xhigh', exact: true }).click()
          await model.getByRole('button', { name: 'xhigh', exact: true, pressed: true }).waitFor()
          const [current] = await proxyFetch(address + '/api/chats').then(response => response.json())
            .then(chats => chats.filter(chat => chat.id === first.id))
          assert.equal(current.model, 'fixture-codex')
          assert.equal(current.effort, 'xhigh')
          await model.getByRole('button', { name: 'Закрыть', exact: true }).click()
          await initialMessage.waitFor()
          await page.getByRole('button', { name: 'Делегаты и цель' }).click()
          await page.getByRole('tab', { name: 'Цель' }).click()
          await page.getByRole('textbox', { name: 'Текст цели' }).fill('Цель Codex')
          await page.getByRole('button', { name: 'Сохранить цель' }).click()
          await page.getByText('/goal · Активна').waitFor()
          await page.getByRole('button', { name: 'Закрыть панель деталей' }).click()
          await page.getByRole('textbox', { name: 'Текст сообщения' }).fill('approval')
          await page.getByRole('button', { name: 'Отправить сообщение' }).click()
          const approval = feed.getByRole('group', { name: 'Запрос разрешения' })
          await approval.getByText('fixture-action').waitFor()
          await approval.getByRole('button', { name: 'Разрешить', exact: true }).click()
          await approval.waitFor({ state: 'hidden' })
          await feed.locator('article:not(.msg--streaming)').getByText('Codex: approval', { exact: true }).waitFor()
          await page.getByRole('button', { name: 'Управление чатом', exact: true }).click()
          const menu = page.getByRole('dialog', { name: 'Управление чатом' })
          await menu.getByRole('button', { name: 'Сжать контекст (/compact)' }).click()
          const compact = feed.locator('article').filter({ hasText: '/compact' })
          await compact.getByText('Доставлено', { exact: true }).waitFor()
          await page.getByRole('button', { name: 'Управление чатом', exact: true }).click()
          await menu.getByRole('button', { name: 'Перезапустить процесс чата' }).click()
          await menu.waitFor({ state: 'hidden' })

          await page.getByRole('separator', { name: 'Ширина списка чатов' }).press('End')
          await notes(unfiled).locator('.chat-item').click()
          for (const [modelId, shortLabel, fiveHour, weekly, fiveHourColor] of [
            ['gemini-4-neon-medium', 'gemini-4-neon · med', 94, 4, 'ok'],
            ['claude-sonnet-4-6', 'sonnet-4-6', 40, 0, 'warn']
          ]) {
            await openModel()
            await model.getByRole('button', { name: new RegExp(`^${modelId}`) }).click()
            await model.waitFor({ state: 'hidden' })
            await toolbar.getByTitle(`Модель · 5ч: ${fiveHour}%, Неделя: ${weekly}%`, { exact: true }).waitFor()
            await notes(unfiled).locator('.chat-item__model').getByText(shortLabel, { exact: true }).waitFor()
            assert.deepEqual(await quotaTracks.evaluateAll(tracks => tracks.map(({ firstElementChild: fill }) =>
              [fill.style.width, fill.style.background])),
            [[`${fiveHour}%`, `var(--status-${fiveHourColor})`], [`${weekly}%`, 'var(--status-err)']])
          }
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
          document.querySelector('.app-shell').scrollWidth <= innerWidth), true)
        assert.equal(await feed.evaluate(element => element.scrollWidth <= element.clientWidth), true)
        assert.equal(await page.locator('.chat-list').evaluate(element => element.scrollWidth <= element.clientWidth), true)
        if (process.env.COCKPIT_SMOKE_SCREENSHOTS) await page.screenshot({ path: join('var', `smoke-${width}.png`) })
        assert.deepEqual(consoleErrors, [])
      } finally { await page.close() }
    })
  }
  await t.test('Feed TTS starts at the first visible answer and reads the loaded answers in order', async () => {
    const active = await post('/api/chats', { title: 'Проверка чтения с экрана' })
    const path = `/api/chats/${active.id}/messages`
    const medium = 'Начало видимой цепочки'
    const prompts = [
      { text: 'Верхний ответ вне экрана' },
      { text: medium + '\n' + 'Строка средней длины.\n'.repeat(22).trimEnd() },
      { text: 'Вход из скрипта', senderKind: 'script' },
      { text: 'Вход из другого чата', senderKind: 'chat' },
      { text: 'Последний ответ' }
    ]
    for (const [index, prompt] of prompts.entries()) await post(path, { ...prompt, clientMessageId: `read-fixture-${index}` })
    await until(async () => {
      const { messages } = await proxyFetch(address + path).then(response => response.json())
      return messages.filter(message => message.role === 'assistant').length === prompts.length
    })
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
    try {
      await page.addInitScript(mockSpeech)
      await page.goto(address + `/?chat=${active.id}`)
      await page.getByLabel('Логин', { exact: true }).fill('local')
      await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
      await page.getByRole('button', { name: 'Войти', exact: true }).click()
      const replies = page.locator('.feed .msg--assistant[data-msg-id]')
      await replies.nth(4).waitFor()
      const mediumMessage = page.locator('.feed .msg--user').filter({ hasText: medium })
      assert.equal(await mediumMessage.getByRole('button', { name: 'Развернуть', exact: true }).count(), 0)
      assert.ok(await mediumMessage.locator('.msg__body').evaluate(element =>
        element.clientHeight > 360 && element.clientHeight < 760 && element.clientHeight === element.scrollHeight))

      await replies.nth(1).evaluate(element => {
        const feed = element.closest('.feed')
        feed.scrollTop += element.getBoundingClientRect().top - feed.getBoundingClientRect().top - 12
      })
      assert.ok(await replies.first().evaluate(element =>
        element.getBoundingClientRect().bottom <= element.closest('.feed').getBoundingClientRect().top))
      assert.ok(await replies.last().evaluate(element =>
        element.getBoundingClientRect().top >= element.closest('.feed').getBoundingClientRect().bottom))
      const navigation = page.getByRole('group', { name: 'Навигация и озвучка' })
      const speak = navigation.getByRole('button', { name: 'Озвучить с текущего места и ждать новых', exact: true })
      const stop = navigation.getByRole('button', { name: 'Остановить озвучку', exact: true })
      assert.equal(await speak.getAttribute('title'), 'Озвучить с текущего места вниз')
      await speak.click()
      await page.locator('.msg.is-speaking').getByText(`Ответ: ${medium}`, { exact: true }).waitFor()
      assert.equal(await stop.getAttribute('aria-pressed'), 'true')
      await stop.click()
      await page.evaluate(() => window.finishTts())
      assert.equal(await speak.getAttribute('aria-pressed'), 'false')
      assert.equal(await page.locator('.msg.is-speaking').count(), 0)
      assert.equal(await page.evaluate(() => window.ttsCalls.length), 1)

      await speak.click()
      for (let index = 1; index < prompts.length; index++) {
        await page.locator('.msg.is-speaking').getByText(`Ответ: ${prompts[index].text.split('\n')[0]}`, { exact: true }).waitFor()
        await page.evaluate(() => window.finishTts())
      }
      await page.locator('.msg.is-speaking').waitFor({ state: 'detached' })
      assert.equal(await stop.getAttribute('aria-pressed'), 'true')
      assert.equal(await stop.getAttribute('title'), 'Ждёт новых сообщений · нажмите, чтобы остановить')
      const spoken = await page.evaluate(() => window.ttsCalls.slice(1).map(call => call.text))
      const timestamp = /^Сообщение в [^.]+\. /
      for (const text of spoken) assert.match(text, timestamp)
      assert.deepEqual(spoken.map(text => text.replace(timestamp, '')),
        prompts.slice(1).map(prompt => `Ответ: ${prompt.text.split('\n')[0]} блок кода.`))
      await stop.click()
      assert.equal(await speak.getAttribute('aria-pressed'), 'false')
    } finally { await page.close() }
  })
  await t.test('TTS autoplay reads new agent messages in the open chat', async () => {
    const active = await post('/api/chats', { title: 'Проверка автоозвучки' })
    const path = `/api/chats/${active.id}/messages`
    await post(path, { text: 'Ранее загруженное сообщение', clientMessageId: 'tts-history-fixture' })
    await until(async () => {
      const { messages } = await proxyFetch(address + path).then(response => response.json())
      return messages.some(message => message.role === 'assistant')
    })
    const page = await browser.newPage()
    try {
      await page.addInitScript(mockSpeech)
      await page.addInitScript(() => localStorage.setItem('cockpit.tts:local', JSON.stringify({ autoplay: true })))
      await page.goto(address + `/?chat=${active.id}`)
      await page.getByLabel('Логин', { exact: true }).fill('local')
      await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
      await page.getByRole('button', { name: 'Войти', exact: true }).click()
      await page.getByRole('button', { name: 'Озвучить сообщение', exact: true }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.ttsCalls), [])
      await post(path, { text: 'Новый ответ озвучки', clientMessageId: 'tts-live-fixture' })
      await page.locator('.tts-player').getByText('Читает…').waitFor()
      assert.equal(await page.evaluate(() => window.ttsCalls.length), 1)
      assert.match(await page.evaluate(() => window.ttsCalls[0].text), /Новый ответ озвучки/)
    } finally { await page.close() }
  })
  await t.test('live statuses move chats through the working filter without reloading', async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 860 } })
    try {
      await archiveBridge(false)
      await page.goto(address + '/?chat=smoke-bridge')
      await page.getByLabel('Логин', { exact: true }).fill('local')
      await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
      await page.getByRole('button', { name: 'Войти', exact: true }).click()
      await page.getByRole('heading', { name: 'Чат моста' }).waitFor()
      await page.getByRole('tab', { name: 'В работе' }).click()
      const card = page.getByRole('region', { name: 'Без папки', exact: true })
        .locator('.chat-item').filter({ hasText: 'Чат моста' })
      const nowCard = page.getByRole('region', { name: 'Сейчас', exact: true })
        .locator('.chat-item').filter({ hasText: 'Чат моста' })
      assert.equal(await card.count(), 0)
      assert.equal(await nowCard.count(), 0)
      const header = page.locator('.chat-header')
      const progress = page.locator('.live-progress')
      const timer = progress.locator('.live-progress__timer')
      const bar = progress.getByRole('progressbar', { name: 'Прогноз выполнения хода' })
      const publish = status => writeFile(bridgeStatus, JSON.stringify({ 'native-fixture': status }))
      const apiStatus = async () => (await proxyFetch(address + '/api/chats').then(response => response.json()))
        .find(chat => chat.id === 'smoke-bridge').liveStatus
      const startedAt = Date.now() - 10_000
      const active = { state: 'running', label: 'Думает…', action: 'Думает…', startedAt, delegates: 2,
        stepCount: 1, activeToolCount: 0 }
      await publish(active)
      const mini = card.getByRole('progressbar', { name: 'Думает…' })
      await mini.waitFor()
      await nowCard.getByRole('progressbar', { name: 'Думает…' }).waitFor()
      assert.deepEqual(await mini.evaluate(element => {
        const { width, height } = element.getBoundingClientRect()
        return [width, height, element.querySelector('text').textContent,
          getComputedStyle(element.querySelector('.chat-progress__spark')).animationName,
          getComputedStyle(element.querySelector('text')).animationName]
      }), [20, 20, '1', 'spin', 'none'])
      assert.equal(Number(await mini.locator('.chat-progress__fill').getAttribute('stroke-dashoffset')),
        100 - Number(await mini.getAttribute('aria-valuenow')))
      await header.locator('.bridge-badge + .live-badge[title="Думает…"]').waitFor()
      for (const scope of [card, header]) {
        const badge = scope.locator('.delegate-badge')
        await badge.waitFor()
        assert.equal(await badge.innerText(), '2')
        assert.equal(await badge.evaluate(element => getComputedStyle(element).color), 'rgb(15, 118, 110)')
        assert.deepEqual(await badge.evaluate(element => [
          getComputedStyle(element.querySelector('.delegate-gear-spin')).animationDuration,
          getComputedStyle(element.querySelector('span')).animationName
        ]), ['3.5s', 'none'])
      }
      const separator = page.getByRole('separator', { name: 'Ширина списка чатов' })
      await separator.press('Home')
      assert.equal(await separator.getAttribute('aria-valuenow'), '136')
      assert.ok(await card.evaluate(element => {
        const row = element.querySelector('.chat-item__top')
        const [ring, delegates, title] = row.children
        const bounds = row.getBoundingClientRect()
        return ring.matches('.chat-progress') && delegates.matches('.delegate-badge') && title.matches('.chat-item__title') &&
          [ring, delegates].every(badge => {
            const box = badge.getBoundingClientRect()
            return box.left >= bounds.left && box.right <= bounds.right && box.width > 0
          }) && getComputedStyle(element).borderTopWidth === '1px'
      }))
      await separator.press('ArrowRight')
      assert.equal(await separator.getAttribute('aria-valuenow'), '146')
      assert.equal(await header.getByRole('button', { name: /делегат/i }).count(), 1)
      assert.equal(await header.getByRole('button', { name: /детали чата/i }).count(), 0)
      await progress.getByRole('status').getByText('Думает…').waitFor()
      await bar.waitFor()
      assert.equal(await progress.getByRole('button', { name: 'Остановить текущий ход' }).count(), 0)
      const elapsed = await timer.innerText()
      assert.match(elapsed, /^00:1\d$/)
      await timer.filter({ hasNotText: elapsed }).waitFor()
      assert.deepEqual(await apiStatus(), active)

      const earlierPct = Number(await bar.getAttribute('aria-valuenow'))
      await publish({ ...active, stepCount: 3 })
      await progress.getByText('Ход 3 ·').waitFor()
      await mini.locator('text').filter({ hasText: /^3$/ }).waitFor()
      assert.ok(Number(await bar.getAttribute('aria-valuenow')) > earlierPct)

      const action = 'Читает файл main.tsx'
      const tool = { ...active, label: action, action, stepCount: 4, activeToolCount: 1 }
      await publish(tool)
      await progress.getByRole('status').getByText(tool.action).waitFor()
      await card.locator('.chat-item__preview--running').getByText(tool.action).waitFor()
      assert.deepEqual(await apiStatus(), tool)
      for (const [width, height] of [[390, 844], [800, 860], [1440, 900]]) {
        await page.setViewportSize({ width, height })
        assert.ok(await progress.evaluate(element => element.scrollWidth <= element.clientWidth))
        const [pct, fillWidth] = await bar.evaluate(element => [
          Number(element.getAttribute('aria-valuenow')), element.querySelector('.live-progress__bar').style.width
        ])
        assert.ok(pct >= 6 && pct <= 96)
        assert.equal(fillWidth, `${pct}%`)
      }
      await page.setViewportSize({ width: 800, height: 860 })

      const queue = page.getByRole('region', { name: 'Очередь сообщений' })
      const queuedItems = [{ id: 'legacy-queue-1', text: 'Ожидает в старом Пульте' },
        { id: 'legacy-queue-2', text: 'Второе сообщение ' + 'тест '.repeat(30) }]
      await publish({ ...tool, queuedItems, queuePaused: true })
      await queue.getByText('Очередь (2) · На паузе').waitFor()
      assert.deepEqual(await queue.getByRole('listitem').allTextContents(), queuedItems.map(item => item.text))
      assert.equal(await queue.getByRole('button').count(), 1)
      assert.equal(await queue.getByRole('button', { name: /Очередь \(2\)/ }).getAttribute('aria-expanded'), 'true')
      for (const [width, height] of [[390, 844], [800, 860], [1440, 900]]) {
        await page.setViewportSize({ width, height })
        assert.ok(await queue.evaluate(element => element.scrollWidth <= element.clientWidth))
      }
      await page.setViewportSize({ width: 800, height: 860 })
      await post('/api/chats/smoke-bridge/queue/pause', { paused: true })
      await post('/api/chats/smoke-bridge/messages', { text: 'Ожидает в Lite', clientMessageId: 'queue-priority' })
      await queue.getByText('Очередь (1) · На паузе').waitFor()
      assert.equal(await queue.getByText('Ожидает в Lite', { exact: true }).isVisible(), true)
      await queue.getByRole('button', { name: 'Отменить ожидающее сообщение' }).click()
      await queue.getByText('Очередь (2) · На паузе').waitFor()
      await post('/api/chats/smoke-bridge/queue/pause', { paused: false })
      await publish({ ...tool, queuedItems, queuePaused: false })
      await queue.getByText('Очередь (2)', { exact: true }).waitFor()
      assert.equal((await apiStatus()).queuePaused, false)
      await publish({ ...tool, queuedItems: [], queuePaused: false })
      await queue.waitFor({ state: 'detached' })

      await publish({ ...tool, startedAt: startedAt - 60_000 })
      await timer.filter({ hasText: /^01:/ }).waitFor()

      await publish({ state: 'delegate', label: 'Делегат: Проверка' })
      await card.getByTitle('В работе делегатов/скриптов: 1').waitFor()
      const badge = header.getByRole('button', { name: 'В работе делегатов/скриптов: 1' })
      await badge.waitFor()
      await progress.waitFor({ state: 'hidden' })
      assert.equal(await card.locator('.chat-progress').count(), 0)
      assert.equal(await header.locator('.live-badge').count(), 0)
      assert.deepEqual(await apiStatus(), { state: 'idle', label: 'Делегат: Проверка', delegates: 1 })

      const worker = { id: 'outside', title: 'Проверка фонового воркера', summary: 'Сверяет тестовые данные.',
        engine: 'codex', startedAt, status: 'running', logPath: delegateLog }
      const script = { id: 'script', title: 'Сборка отчёта', kind: 'script', status: 'completed' }
      const external = { state: 'idle', label: 'Ожидает', delegates: 1, delegateItems: [worker, script] }
      await badge.click()
      await page.getByRole('tab', { name: 'Делегаты', selected: true }).waitFor()
      await publish(external)
      await card.locator('.chat-item__preview--delegate').getByText('⚙ ' + worker.summary).waitFor()
      const panel = page.getByRole('complementary', { name: 'Детали чата' })
      const workerCard = panel.locator('.delegate-card').filter({ hasText: worker.title })
      await workerCard.getByText(worker.summary).waitFor()
      await workerCard.getByText('Codex', { exact: true }).waitFor()
      await panel.getByText('Скрипт', { exact: true }).waitFor()
      await panel.locator('.delegate-card__summary').getByText(script.title, { exact: true }).waitFor()
      await workerCard.getByText(/^Запущен в \d\d:\d\d$/).waitFor()
      const workerTimer = workerCard.locator('.delegate-card__timer')
      const initialTime = await workerTimer.innerText()
      await workerTimer.filter({ hasNotText: initialTime }).waitFor()
      const logLink = workerCard.getByRole('link', { name: 'Лог', exact: true })
      assert.equal(await logLink.getAttribute('href'), delegateLogUrl)
      assert.equal(await logLink.getAttribute('target'), '_blank')
      assert.equal(await workerCard.getByRole('link', { name: 'Скачать лог' }).getAttribute('href'), delegateLogUrl + '&download=1')
      const logResponse = await proxyFetch(address + delegateLogUrl)
      assert.equal(await logResponse.text(), 'Synthetic worker log')
      assert.match(logResponse.headers.get('content-type'), /^text\/plain/)
      const readDelegates = async () => (await proxyFetch(address + '/api/chats/smoke-bridge/delegates')).json()
      assert.deepEqual(await readDelegates(), [worker, script])
      assert.deepEqual(await apiStatus(), external)
      for (const [width, height] of [[390, 844], [800, 860], [1440, 900]]) {
        await page.setViewportSize({ width, height })
        assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth))
      }
      await page.emulateMedia({ colorScheme: 'dark' })
      assert.equal(await badge.locator('.delegate-badge').evaluate(element => getComputedStyle(element).color), 'rgb(45, 212, 191)')
      await publish({ ...external, delegateItems: [worker, { ...worker, summary: 'Формирует отчёт.' }] })
      await workerCard.getByText('Формирует отчёт.').waitFor()
      assert.equal((await readDelegates()).length, 1)
      assert.equal(await workerCard.count(), 1)
      await writeFile(bridgeStatus, '{}')
      await workerCard.waitFor({ state: 'hidden' })
      await panel.getByRole('button', { name: 'Закрыть панель деталей' }).click()
      await card.waitFor({ state: 'hidden' })
      await nowCard.waitFor({ state: 'hidden' })
      await page.getByRole('tab', { name: 'Все' }).click()
      await card.getByRole('img', { name: 'Остановился' }).waitFor()
    } finally { await page.close() }
  })
  for (const width of [390, 800, 1440]) {
    await t.test(`unread boundary and receipts at ${width}px`, async () => {
      const { id } = await post('/api/chats', { title: `Непрочитанные ${width}` })
      const path = `/api/chats/${id}`
      const db = new DatabaseSync(join(directory, 'cockpit.db'))
      const messageId = index => `unread-${width}-${index}`
      let seenSeq
      try {
        db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
        const insert = db.prepare("INSERT INTO messages(id, chat_id, role, text, created_at) VALUES (?, ?, 'assistant', ?, ?)")
        const start = Date.now()
        for (let index = 0; index < 68; index++) {
          const result = insert.run(messageId(index), id, `Сообщение для проверки ${index}`, start + index)
          if (index === 3) seenSeq = Number(result.lastInsertRowid)
        }
        db.prepare('INSERT INTO user_chats(user_id, chat_id, last_read_seq) VALUES (?, ?, ?)').run('local', id, seenSeq)
        db.exec('COMMIT')
      } finally { db.close() }
      const readSummary = async () => (await proxyFetch(address + '/api/chats').then(response => response.json()))
        .find(chat => chat.id === id)
      const page = await browser.newPage({ viewport: { width, height: 860 }, reducedMotion: 'reduce' })
      try {
        await page.goto(address + `/?chat=${id}`)
        await page.getByLabel('Логин', { exact: true }).fill('local')
        await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
        const anchorResponse = page.waitForResponse(response => response.url().includes(`${path}/messages?afterSeq=${seenSeq}`))
        await page.getByRole('button', { name: 'Войти', exact: true }).click()
        const anchored = await (await anchorResponse).json()
        assert.equal(anchored.anchorId, messageId(4))
        assert.equal(anchored.seenSeq, seenSeq)
        assert.ok(anchored.nextCursor)
        const feed = page.getByRole('region', { name: 'Лента сообщений' })
        const divider = feed.getByRole('separator', { name: 'Новые сообщения' })
        const firstUnread = feed.locator(`[data-msg-id="${messageId(4)}"]`)
        const previouslyRead = feed.locator(`[data-msg-id="${messageId(3)}"]`)
        const label = '✓ Прочитано'
        await divider.waitFor()
        await page.waitForFunction(id => {
          const first = document.getElementById('msg-' + id)
          const divider = first?.previousElementSibling
          const viewport = first?.closest('.feed')?.getBoundingClientRect()
          return divider?.classList.contains('unread-divider') && viewport &&
            Math.abs(divider.getBoundingClientRect().top - viewport.top - 12) <= 2 &&
            first.getBoundingClientRect().top < viewport.bottom
        }, messageId(4))
        assert.equal(await previouslyRead.locator('.msg__bubble > .msg__status-inline')
          .getByText(label, { exact: true }).count(), 1)
        assert.equal(await previouslyRead.locator('.msg__footer').getByText(label, { exact: true }).count(), 0)
        assert.equal(await firstUnread.locator('.msg__status-inline').count(), 0)
        await page.waitForTimeout(350)
        assert.equal((await readSummary()).unread_count, 64)
        await feed.evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }))
        await page.waitForTimeout(350)
        assert.equal((await readSummary()).seenSeq, seenSeq)
        await feed.getByRole('button', { name: 'Загрузить следующие' }).click()
        await feed.locator(`[data-msg-id="${messageId(67)}"]`).waitFor()
        await feed.evaluate(element => element.scrollTo({ top: element.scrollHeight - element.clientHeight - 40, behavior: 'instant' }))
        await page.waitForTimeout(350)
        assert.equal((await readSummary()).unread_count, 64)
        if (width === 800) {
          await post(path + '/messages', { text: 'Во время чтения', clientMessageId: 'unread-in-flight' })
          await feed.locator('[data-msg-id]').getByText('Ответ: Во время чтения', { exact: true }).waitFor()
          await page.waitForTimeout(350)
          assert.equal((await readSummary()).unread_count, 65)
        }
        await feed.evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }))
        await firstUnread.getByText(label, { exact: true }).waitFor()
        assert.equal((await readSummary()).unread_count, 0)
        assert.equal(await divider.count(), 1)
        await page.reload()
        await feed.locator(`[data-msg-id="${messageId(67)}"]`).getByText(label, { exact: true }).waitFor()
        await page.waitForFunction(() => {
          const feed = document.querySelector('.feed')
          return feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 2
        })
        assert.equal(await divider.count(), 0)
      } finally { await page.close() }
    })
  }
  await t.test('message enqueue and composer clear are independent of draft requests', async () => {
    const chat = await post('/api/chats', { title: 'Проверка отправки без ожидания' })
    const path = `/api/chats/${chat.id}`
    await post(path + '/queue/pause', { paused: true })
    const page = await browser.newPage()
    const draftUrl = address + path + '/draft'
    const savedText = async () => (await proxyFetch(draftUrl).then(response => response.json())).text
    const delayedRead = Promise.withResolvers()
    const delayedWrite = Promise.withResolvers()
    try {
      await page.routeWebSocket('**/ws*', socket => socket.close({ code: 1013 }))
      await page.goto(address + `/?chat=${chat.id}`)
      await page.getByLabel('Логин', { exact: true }).fill('local')
      await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
      const loaded = page.waitForResponse(draftUrl)
      await page.getByRole('button', { name: 'Войти', exact: true }).click()
      assert.equal((await loaded).status(), 200)

      const requests = []
      const messagesUrl = address + path + '/messages'
      page.on('request', request => {
        if (request.url() === draftUrl || request.url() === messagesUrl) requests.push(request.method())
      })
      await page.route(draftUrl, async route => {
        if (route.request().method() === 'GET') await delayedRead.promise
        if (route.request().method() === 'PUT' && route.request().postDataJSON().text === 'Сохранение уже началось') {
          const response = await route.fetch()
          await delayedWrite.promise
          return route.fulfill({ response })
        }
        await route.continue()
      })
      const input = page.getByRole('textbox', { name: 'Текст сообщения' })
      const send = page.getByRole('button', { name: 'Отправить сообщение' })
      const queue = page.getByRole('region', { name: 'Очередь сообщений' })
      const sendMessage = async (text, fill = true) => {
        if (fill) await input.fill(text)
        const accepted = page.waitForResponse(response => response.url() === messagesUrl && response.request().method() === 'POST',
          { timeout: 5000 })
        await input.press('Control+Enter')
        assert.equal((await accepted).status(), 202)
        await queue.getByRole('listitem').getByText(text, { exact: true }).waitFor({ timeout: 5000 })
        assert.equal(await input.inputValue(), '')
      }

      await sendMessage('Отправка без предварительного сохранения')
      assert.equal(requests[0], 'POST')
      await until(() => requests.includes('GET'))
      await input.fill('Сохранение уже началось')
      assert.equal(await send.isEnabled(), true)
      const refreshed = page.waitForResponse(draftUrl)
      delayedRead.resolve()
      await refreshed
      await until(async () => await savedText() === 'Сохранение уже началось')
      await sendMessage('Сохранение уже началось', false)
      assert.equal(await savedText(), 'Сохранение уже началось')
      delayedWrite.resolve()
      await until(async () => await savedText() === '')

      await page.route(messagesUrl, route => route.fulfill({ status: 503, json: { error: 'Ошибка тестовой отправки' } }))
      await input.fill('Черновик после ошибки')
      await send.click()
      await page.getByText('Ошибка тестовой отправки', { exact: true }).waitFor()
      assert.equal(await input.inputValue(), 'Черновик после ошибки')
      assert.equal(await send.isEnabled(), true)
      await until(async () => await savedText() === 'Черновик после ошибки')
    } finally {
      delayedRead.resolve()
      delayedWrite.resolve()
      await page.close()
    }
  })

  await t.test('bridge send appears during WebSocket reconnect and merges the legacy echo', async () => {
    const page = await browser.newPage()
    try {
      let reconnect = false
      await page.routeWebSocket('**/ws*', socket => {
        if (reconnect) socket.connectToServer()
        else socket.close({ code: 1013 })
      })
      await archiveBridge(false)
      await post('/api/chats/smoke-bridge/queue/pause', { paused: true })
      await page.goto(address + '/?chat=smoke-bridge')
      await page.getByLabel('Логин', { exact: true }).fill('local')
      await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
      await page.getByRole('button', { name: 'Войти', exact: true }).click()
      await page.getByText('Восстанавливаем соединение').waitFor()
      const feed = page.getByRole('region', { name: 'Лента сообщений' })
      await feed.getByText('История моста', { exact: true }).waitFor()
      const input = 'Отправлено через мост'
      const bubble = page.locator('.msg--user .msg__text').getByText(input, { exact: true })
      const queued = page.getByRole('region', { name: 'Очередь сообщений' }).getByText(input, { exact: true })
      await page.getByRole('textbox', { name: 'Текст сообщения' }).fill(input)
      const accepted = page.waitForResponse(response => response.url() === address + '/api/chats/smoke-bridge/messages' &&
        response.request().method() === 'POST')
      await page.getByRole('button', { name: 'Отправить сообщение' }).click()
      const receiptResponse = await accepted
      assert.equal(receiptResponse.status(), 202)
      const { messageId } = await receiptResponse.json()
      assert.ok(messageId)
      await queued.waitFor()
      assert.equal(await queued.count(), 1)
      assert.equal(await bubble.count(), 0)
      assert.equal(await page.getByText('Восстанавливаем соединение').isVisible(), true)
      reconnect = true
      await post('/api/chats/smoke-bridge/queue/pause', { paused: false })
      await feed.getByText('Ответ через мост', { exact: true }).waitFor()
      await queued.waitFor({ state: 'hidden' })
      assert.equal(await bubble.count(), 1)
      assert.equal(await bubble.locator('xpath=ancestor::article').getAttribute('data-msg-id'), messageId)
      assert.equal(await page.getByText('Доставлено через мост', { exact: true }).count(), 0)
      assert.equal(await page.getByText(/Служба «node»/).count(), 0)
      await page.getByText('Восстанавливаем соединение').waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: 'Управление чатом', exact: true }).click()
      await page.getByRole('button', { name: 'Отключить синхронизацию со старым Пультом', pressed: true }).waitFor()
      await page.keyboard.press('Escape')
      await page.evaluate(() => {
        window.deliveryToastSeen = false
        new MutationObserver(() => {
          window.deliveryToastSeen ||= document.querySelector('.toast')?.textContent === 'Доставлено через мост'
        }).observe(document.body, { childList: true, subtree: true })
      })
      const onlineText = 'Обычная отправка в режиме синхронизации'
      await page.getByRole('textbox', { name: 'Текст сообщения' }).fill(onlineText)
      await page.getByRole('button', { name: 'Отправить сообщение' }).click()
      const onlineMessage = feed.locator('.msg--user').filter({ hasText: onlineText })
      await onlineMessage.locator('.receipt--received, .receipt--delivered').waitFor()
      assert.equal(await page.evaluate(() => window.deliveryToastSeen), false)
    } finally { await page.close() }
  })
  await t.test('history pill counts unloaded messages and jumps to the latest page in dark mode', async () => {
    const historyUrl = address + '/api/chats/smoke-bridge/messages'
    const { messages: [old] } = await proxyFetch(historyUrl).then(response => response.json())
    const at = Date.now() + 1000
    await appendFile(bridgeTranscript, Array.from({ length: 110 }, (_, index) =>
      JSON.stringify({ id: `pill-${index}`, role: 'assistant', text: `История прокрутки ${index}`, createdAt: at + index })
    ).join('\n') + '\n')
    await post('/api/chats/smoke-bridge/messages', { text: 'Импорт страниц истории', clientMessageId: 'pill-import' })
    await until(async () => {
      const { messages } = await proxyFetch(historyUrl).then(response => response.json())
      return messages.some(message => message.text === 'История прокрутки 109')
    })
    const anchor = await until(async () => {
      const current = await proxyFetch(historyUrl + '?anchor=' + encodeURIComponent(old.id)).then(response => response.json())
      return current.afterCount > 50 && current
    })
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', reducedMotion: 'no-preference' })
    try {
      await page.goto(address + '/?chat=smoke-bridge#msg-' + encodeURIComponent(old.id))
      await page.getByLabel('Логин', { exact: true }).fill('local')
      await page.getByLabel('Пароль', { exact: true }).fill(operatorPassword)
      await page.getByRole('button', { name: 'Войти', exact: true }).click()
      const feed = page.getByRole('region', { name: 'Лента сообщений' })
      await feed.locator('.is-highlighted[data-msg-id]').waitFor()
      await feed.getByRole('button', { name: 'Загрузить следующие' }).waitFor()
      await feed.evaluate(element => element.scrollTo({ top: element.scrollHeight, behavior: 'instant' }))
      const jump = page.getByRole('button', { name: `↓ ниже: ${anchor.afterCount} / ${anchor.total}` })
      await jump.waitFor()
      assert.equal(await jump.getAttribute('data-below'), String(anchor.afterCount))
      assert.equal(await jump.getAttribute('data-progress'), '0')
      assert.deepEqual(await jump.locator('.jump-bottom__fill').evaluate(fill => {
        const { backgroundColor, color, transitionProperty } = getComputedStyle(fill)
        return { backgroundColor, color, transitionProperty }
      }), { backgroundColor: 'rgb(182, 171, 255)', color: 'rgb(255, 255, 255)', transitionProperty: 'clip-path' })
      await jump.click()
      await feed.getByText('История прокрутки 109', { exact: true }).waitFor()
      await page.locator('.jump-bottom').waitFor({ state: 'hidden' })
      assert.ok(await feed.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop <= 2))
    } finally { await page.close() }
  })
  await t.test('service worker on mobile viewport clears legacy shell caches, does not intercept navigation, and recovers after offline', async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      extraHTTPHeaders: { 'x-cockpit-user': 'local' }
    })
    const page = await context.newPage()
    try {
      const rootResponse = await fetch(address + '/', { redirect: 'manual' })
      assert.equal(rootResponse.status, 200)
      assert.equal(rootResponse.headers.get('cache-control'), 'no-cache')

      // Open `/` first so we can seed legacy `cockpit-lite-shell-*` caches and then re-register SW.
      await page.goto(address)
      await page.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/sw.js'))
      await page.locator('.model-pill').waitFor()

      // Seed legacy caches + an unrelated cache, unregister and re-register SW to simulate upgrade from v1/v2.
      await page.evaluate(async () => {
        const regs = await navigator.serviceWorker.getRegistrations()
        await Promise.all(regs.map(reg => reg.unregister()))
        await caches.open('cockpit-lite-shell-1')
        await caches.open('cockpit-lite-shell-2')
        await caches.open('unrelated-keep-cache')
      })

      const authRequests = []
      page.on('request', req => {
        if (new URL(req.url()).pathname === '/api/auth/me') authRequests.push(req.url())
      })

      // Reload `/` -> SW activates, purges `cockpit-lite-shell-*`, and navigation is NOT intercepted by SW.
      const reloadResponse = await page.reload()
      assert.equal(reloadResponse.status(), 200)
      assert.equal(reloadResponse.fromServiceWorker(), false)
      await page.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/sw.js'))
      await page.locator('.model-pill').waitFor()
      assert.ok(authRequests.length >= 1, 'GET /api/auth/me must fire after GET /')

      // Confirm legacy shell caches were deleted and unrelated cache preserved, and second reload also bypasses SW fetch.
      const remainingCaches = await page.evaluate(async () => {
        const keys = await caches.keys()
        await caches.delete('unrelated-keep-cache')
        return keys
      })
      assert.deepEqual(remainingCaches, ['unrelated-keep-cache'])

      // Second reload with active SW: still no fetch interception and `/api/auth/me` fires immediately.
      authRequests.length = 0
      const secondReload = await page.reload()
      assert.equal(secondReload.status(), 200)
      assert.equal(secondReload.fromServiceWorker(), false)
      await page.locator('.model-pill').waitFor()
      assert.ok(authRequests.length >= 1, 'GET /api/auth/me must fire on subsequent PWA reloads')

      // Deep link with `?chat=...` loads cleanly with active SW.
      const chatLinkResponse = await page.goto(address + '/?chat=smoke-bridge')
      assert.equal(chatLinkResponse.status(), 200)
      assert.equal(chatLinkResponse.fromServiceWorker(), false)
      await page.locator('.model-pill').waitFor()

      // Offline -> online transition recovers cleanly on reload.
      await context.setOffline(true)
      const offlineFetchFailed = await page.evaluate(() => fetch('/api/health').then(() => false, () => true))
      assert.equal(offlineFetchFailed, true)
      await context.setOffline(false)
      authRequests.length = 0
      const recovered = await page.reload()
      assert.equal(recovered.status(), 200)
      assert.equal(recovered.fromServiceWorker(), false)
      await page.locator('.model-pill').waitFor()
      assert.ok(authRequests.length >= 1, 'GET /api/auth/me must fire after coming back online')
    } finally {
      await context.close()
    }
  })
  await until(async () => (await readFile(`/proc/${server.pid}/task/${server.pid}/children`, 'utf8')).trim() === '')
  t.diagnostic(`release pid=${server.pid} after UI turns ${await memory()}`)
})
