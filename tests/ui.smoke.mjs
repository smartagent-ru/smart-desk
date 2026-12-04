import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { fixture, png, scratch, until } from './helpers.mjs'

test('release RSS and responsive real REST/WS UI', { timeout: 90_000 }, async t => {
  const { directory, clean } = await scratch()
  const server = spawn(process.execPath, ['dist/server/index.js'], {
    env: { ...process.env, COCKPIT_DATA_DIR: directory, COCKPIT_PORT: '0',
      COCKPIT_HOST: '127.0.0.1', COCKPIT_AUTH_MODE: 'local', COCKPIT_AGY_BIN: fixture },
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
  async function rss() {
    const status = await readFile(`/proc/${server.pid}/status`, 'utf8')
    const kib = Number(status.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1])
    assert.ok(kib > 0 && kib <= 97_656, `RSS ${kib} KiB exceeds 100 MB`)
    const children = await readFile(`/proc/${server.pid}/task/${server.pid}/children`, 'utf8')
    assert.equal(children.trim(), '', 'The RSS check requires no child CLI')
    return kib
  }
  t.diagnostic(`release pid=${server.pid} idle RSS=${await rss()} KiB, child CLI=0`)
  async function post(path, body) {
    const response = await fetch(address + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.ok(response.ok, `POST ${path}: ${response.status}`)
    return response.json()
  }
  const first = await post('/api/chats', { title: 'Проверка релиза' })
  await post('/api/chats', { title: 'Заметки' })
  await post(`/api/chats/${first.id}/messages`, { text: 'Начальная проверка', clientMessageId: 'smoke-seed' })
  await until(async () => {
    const { messages } = await fetch(address + `/api/chats/${first.id}/messages`).then(response => response.json())
    return messages.some(message => message.role === 'assistant')
  })
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, LANG: process.env.LANG },
    headless: true })
  for (const [width, height] of [[390, 844], [800, 860], [1440, 900]]) {
    await t.test(`${width}×${height}`, async () => {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: 'light', reducedMotion: 'reduce', hasTouch: width < 1000 })
      const consoleErrors = []
      page.on('pageerror', error => consoleErrors.push(error.message))
      page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text() + " " + message.location().url.replace(address, "")) })
      try {
        await page.goto(address)
        await page.getByRole('heading', { name: 'Проверка релиза' }).waitFor()
        const feed = page.getByRole('region', { name: 'Лента сообщений' })
        const initialMessage = feed.locator('.msg__text').getByText('Начальная проверка', { exact: true })
        await initialMessage.waitFor()
        await page.getByRole('button', { name: 'Заполненность контекста' }).click()
        await page.getByRole('dialog', { name: 'Информация о контексте' }).waitFor()
        await page.getByText('300 токенов / 1').waitFor()
        await page.getByRole('button', { name: 'Закрыть контекст' }).click()
        await page.getByRole('button', { name: 'Делегаты и детали чата' }).click()
        await page.getByRole('tab', { name: 'Цель' }).click()
        if (width === 390) {
          await page.getByRole('textbox', { name: 'Текст цели' }).fill('Синтетическая цель')
          await page.getByRole('button', { name: 'Сохранить цель' }).click()
          await page.getByText('/goal · Активна').waitFor()
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
        await page.getByRole('button', { name: 'Закрыть панель деталей' }).click()
        if (width === 390) {
          await page.getByRole('button', { name: 'Открыть список чатов' }).click()
          await page.getByRole('button', { name: /Заметки/ }).waitFor()
          await page.getByRole('button', { name: 'Закрыть чаты', exact: true }).click()
          const input = page.getByRole('textbox', { name: 'Текст сообщения' })
          await input.fill('Черновик на телефоне')
          await until(async () => {
            const response = await fetch(address + `/api/chats/${first.id}/draft`)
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
          await page.locator('input[type=file]').setInputFiles({ name: 'preview.png', mimeType: 'image/png', buffer: png })
          await page.getByAltText('Прикреплённое изображение').waitFor()
          await input.fill('slow smoke')
          await page.getByRole('button', { name: 'Отправить сообщение' }).click()
          await page.getByRole('button', { name: 'Остановить текущий ход' }).waitFor()
          await feed.locator('article:not(.msg--streaming)').getByText(/^Изображение прочитано/).waitFor()
          await feed.getByText('Доставлено', { exact: true }).last().waitFor()
          await page.getByRole('button', { name: 'Открыть изображение' }).last().click()
          await page.getByRole('dialog', { name: 'Просмотр изображения' }).waitFor()
          await page.keyboard.press('Escape')
          await page.getByRole('button', { name: /Цитата Начальная проверка/ }).click()
          await page.locator('.msg.is-highlighted').waitFor()
        }
        if (width === 390) await page.getByRole('button', { name: 'Переключить тему' }).click()
        else await page.getByRole('button', { name: 'Тёмная', exact: true }).click()
        if (width === 390) await page.getByRole('button', { name: 'Переключить тему' }).click()
        await page.locator('html[data-theme=dark]').waitFor()
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
          document.querySelector('.app-shell').scrollWidth <= innerWidth), true)
        if (process.env.COCKPIT_SMOKE_SCREENSHOTS) await page.screenshot({ path: join('var', `smoke-${width}.png`) })
        assert.deepEqual(consoleErrors, [])
      } finally { await page.close() }
    })
  }
  await until(async () => (await readFile(`/proc/${server.pid}/task/${server.pid}/children`, 'utf8')).trim() === '')
  t.diagnostic(`release pid=${server.pid} after UI turns RSS=${await rss()} KiB, child CLI=0`)
})
