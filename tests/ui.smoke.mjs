import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { fixture, png, scratch, until } from './helpers.mjs'

test('release RSS and responsive real REST/WS UI', { timeout: 90_000 }, async t => {
  const { directory, clean } = await scratch()
  const config = join(directory, 'smoke.toml')
  const quotaFile = join(directory, 'quotas.json')
  await writeFile(quotaFile, JSON.stringify({ fiveHour: 12, weekly: 35 }))
  const codexLog = JSON.stringify(join(directory, 'codex.ndjson'))
  await writeFile(config, `
[profiles.default]
driver = "agy"

[profiles.codex]
driver = "codex"
label = "Синтетический профиль"
model = "fixture-codex"
env = { FAKE_CODEX_LOG = ${codexLog}, FAKE_CODEX_QUOTAS = "1" }

[[quotas.sources]]
profile = "default"
file = ${JSON.stringify(quotaFile)}
`)
  const server = spawn(process.execPath, ['dist/server/index.js'], {
    env: { ...process.env, COCKPIT_CONFIG: config, COCKPIT_DATA_DIR: directory, COCKPIT_PORT: '0', COCKPIT_IDLE_MINUTES: '0',
      COCKPIT_HOST: '127.0.0.1', COCKPIT_AUTH_MODE: 'local', COCKPIT_AGY_BIN: fixture,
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
  const longText = 'Строка для прокрутки.\n'.repeat(40).trimEnd()
  await post(`/api/chats/${first.id}/messages`, { text: longText, clientMessageId: 'smoke-scroll' })
  for (const word of ['Первый', 'Второй']) {
    await post(`/api/chats/${first.id}/messages`, { text: `wave-question ${word}`, clientMessageId: `question-${word}` })
  }
  await until(async () => {
    const [chat] = await fetch(address + '/api/chats').then(response => response.json())
    return chat.question_count === 2
  })
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, LANG: process.env.LANG },
    headless: true })
  for (const [width, height] of [[390, 844], [800, 860], [1440, 900]]) {
    await t.test(`${width}×${height}`, async () => {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: 'light', reducedMotion: 'reduce', hasTouch: width < 1000 })
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      const consoleErrors = []
      page.on('pageerror', error => consoleErrors.push(error.message))
      page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text() + " " + message.location().url.replace(address, "")) })
      try {
        await page.goto(address)
        await page.getByRole('heading', { name: 'Проверка релиза' }).waitFor()
        const feed = page.getByRole('region', { name: 'Лента сообщений' })
        const initialMessage = feed.locator('.msg__text').getByText('Начальная проверка', { exact: true })
        await initialMessage.waitFor()
        const longMessage = feed.locator('article.msg--user').filter({ hasText: 'Строка для прокрутки.' })
        const body = longMessage.locator('.msg__body')
        const expand = longMessage.getByRole('button', { name: 'Развернуть', exact: true })
        const collapse = longMessage.getByRole('button', { name: 'Свернуть', exact: true })
        const assertCollapsed = async () => {
          await expand.waitFor()
          assert.equal(await expand.getAttribute('aria-expanded'), 'false')
          assert.ok(await body.evaluate(element => element.clientHeight === 320 &&
            element.scrollHeight > 360 && getComputedStyle(element).maskImage.startsWith('linear-gradient')))
        }
        await assertCollapsed()
        assert.ok((await expand.boundingBox()).height >= 44)
        assert.equal(await initialMessage.locator('xpath=ancestor::article').getByRole('button', { name: 'Развернуть', exact: true }).count(), 0)
        await expand.click()
        await collapse.waitFor()
        assert.equal(await collapse.getAttribute('aria-expanded'), 'true')
        assert.ok(await body.evaluate(element => element.clientHeight > 360 && element.clientHeight === element.scrollHeight))
        assert.equal(await body.locator('p').textContent(), longText)
        const composer = page.getByRole('textbox', { name: 'Текст сообщения' })
        await composer.fill('Проверка перерисовки')
        await collapse.waitFor()
        await composer.fill('')
        await feed.evaluate(element => element.scrollTo({ top: 0, behavior: 'instant' }))
        const jump = page.getByRole('button', { name: '↓ Вниз к новым' })
        await jump.waitFor()
        const feedBox = await feed.boundingBox()
        const jumpBox = await jump.boundingBox()
        assert.ok(jumpBox.x >= feedBox.x && jumpBox.x + jumpBox.width <= width)
        assert.equal(feedBox.x + feedBox.width - (jumpBox.x + jumpBox.width), 16)
        assert.ok(jumpBox.width <= feedBox.width - 32)
        await jump.click()
        await jump.waitFor({ state: 'hidden' })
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
        const clock = page.getByRole('button', { name: 'Отложенная отправка' })
        await clock.click()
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
          await page.mouse.move(box.x + box.width / 2 + 60, box.y + 100, { steps: 4 })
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
          assert.equal((await feed.boundingBox()).width, width)
          assert.equal(await feed.evaluate(element => getComputedStyle(element.querySelector('.feed__inner')).maxWidth), 'none')
          if (width === 800) {
            await page.setViewportSize({ width: 720, height })
            assert.equal((await feed.boundingBox()).width, 720)
            await showSidebar.click()
            await sidebar.waitFor()
            await page.getByRole('button', { name: 'Свернуть список чатов' }).click()
            await page.setViewportSize({ width, height })
          }
          await showSidebar.click()
          await sidebar.waitFor()
          await page.reload()
          await page.getByRole('heading', { name: 'Проверка релиза' }).waitFor()
          assert.equal((await sidebar.boundingBox()).width, before + 60)
          await separator.press('End')
          await page.waitForFunction(() => document.getElementById('chat-sidebar').offsetWidth === 480)
          assert.equal(await page.evaluate(() => document.querySelector('.app-shell').scrollWidth <= innerWidth), true)
          await separator.press('Home')
          await page.waitForFunction(() => document.getElementById('chat-sidebar').offsetWidth === 220)
        }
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
          await input.evaluate((element, bytes) => {
            const clipboardData = new DataTransfer()
            clipboardData.items.add(new File([new Uint8Array(bytes)], 'preview.png', { type: 'image/png' }))
            element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
          }, [...png])
          await page.getByAltText('Прикреплённое изображение').waitFor()
          await input.fill('slow smoke')
          await page.getByRole('button', { name: 'Отправить сообщение' }).click()
          await page.getByRole('button', { name: 'Остановить текущий ход' }).waitFor()
          await feed.locator('article:not(.msg--streaming)').getByText(/^Изображение прочитано/).waitFor()
          await feed.getByText('Доставлено', { exact: true }).last().waitFor()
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
          await page.getByRole('button', { name: 'Предыдущий вопрос' }).click()
          await latestQuestion.locator('xpath=self::*[contains(@class,"is-highlighted")]').waitFor()
          await page.getByRole('button', { name: 'Предыдущий вопрос' }).click()
          await olderQuestion.locator('xpath=self::*[contains(@class,"is-highlighted")]').waitFor()
          await page.getByRole('button', { name: 'Следующий вопрос' }).click()
          const fileChip = latestQuestion.locator('p > .file-reference')
          const fileLink = fileChip.getByRole('link', { name: 'notes.md', exact: true })
          assert.equal(await fileLink.getAttribute('href'), 'file:///workspace/notes.md')
          assert.equal(await fileLink.getAttribute('title'), '/workspace/notes.md')
          assert.equal(await fileChip.evaluate(element => getComputedStyle(element).display), 'inline-flex')
          assert.equal(await fileChip.evaluate(element => element.parentElement.textContent), 'См. notes.md с заметками.')
          await fileChip.getByRole('button', { name: 'Копировать путь' }).click()
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '/workspace/notes.md')
          const steps = latestQuestion.locator('details')
          assert.equal(await steps.getAttribute('open'), null)
          await steps.locator('summary').click()
          await steps.getByText('fixture_tool').waitFor()
          await latestQuestion.locator('.code-block').getByRole('button', { name: 'Копировать', exact: true }).click()
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'fixture output')
          await latestQuestion.getByRole('button', { name: 'Копировать ссылку', exact: true }).click()
          const link = await page.evaluate(() => navigator.clipboard.readText())
          assert.equal(new URL(link).searchParams.get('chat'), first.id)
          assert.equal(new URL(link).hash, '#' + await latestQuestion.getAttribute('id'))
          await page.goto(link)
          await latestQuestion.locator('xpath=self::*[contains(@class,"is-highlighted")]').waitFor()
          await feed.evaluate(element => element.scrollTo({ top: 0, behavior: 'instant' }))
          await page.getByRole('button', { name: '↓ Вниз к новым' }).click()
          await page.getByRole('button', { name: /Прочитано/ }).click()
          await page.getByRole('button', { name: /Прочитано/ }).waitFor({ state: 'hidden' })

          await page.getByRole('button', { name: 'Управление папками' }).click()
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
          await chatDialog.getByRole('button', { name: 'Копировать ссылку на чат' }).click()
          assert.equal(new URL(await page.evaluate(() => navigator.clipboard.readText())).hash, '')
          await chatDialog.waitFor({ state: 'hidden' })
          await page.getByRole('button', { name: 'Массовая смена модели' }).click()
          const bulk = page.getByRole('dialog', { name: 'Массовая смена модели' })
          assert.equal(await bulk.getByRole('checkbox', { name: /Проверка релиза/ }).isDisabled(), true)
          assert.equal(await bulk.getByRole('checkbox', { name: 'Заметки' }).isChecked(), true)
          await bulk.getByRole('combobox', { name: 'Профиль и модель' })
            .selectOption({ label: 'Синтетический профиль · fixture-codex' })
          await bulk.getByRole('button', { name: 'Применить к выбранным чатам' }).click()
          await bulk.waitFor({ state: 'hidden' })
          await page.getByText(/Переключено: 1/).waitFor()
          await page.getByRole('combobox', { name: 'Папка в списке чатов' }).selectOption({ label: 'Синтетическая папка' })
          await page.getByRole('button', { name: /Проверка релиза/ }).waitFor()
          assert.equal(await page.getByRole('button', { name: /Заметки/ }).count(), 0)

          const queue = page.getByRole('region', { name: 'Очередь сообщений' })
          assert.equal(await queue.count(), 0)
          await post(`/api/chats/${first.id}/queue/pause`, { paused: true })
          await queue.getByText('Очередь (0) · На паузе').waitFor()
          await page.getByRole('button', { name: 'Срочно', exact: true }).click()
          await composer.fill('Текст в очереди')
          await composer.press('Control+Enter')
          await queue.getByText('⚡ Текст в очереди').waitFor()
          await queue.getByRole('button', { name: 'Редактировать ожидающее сообщение' }).click()
          const edit = page.getByRole('dialog', { name: 'Редактировать ожидающее сообщение' })
          await edit.getByRole('textbox').fill('Новый текст')
          await edit.getByRole('button', { name: 'Сохранить', exact: true }).click()
          await queue.getByText('⚡ Новый текст').waitFor()
          await queue.getByRole('button', { name: 'Отменить ожидающее сообщение' }).click()
          await queue.getByText('⚡ Новый текст').waitFor({ state: 'hidden' })
          await queue.getByRole('button', { name: 'Возобновить очередь' }).click()
          await queue.waitFor({ state: 'detached' })

          await page.locator('input[type=file]').setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') })
          await page.locator('.composer-attach').getByText('fixture.txt').waitFor()
          await page.getByRole('button', { name: 'Отправить сообщение' }).click()
          await feed.getByRole('link', { name: 'fixture.txt' }).waitFor()
          await feed.locator('article:not(.msg--streaming)').getByText('Документ прочитан: fixture').waitFor()
        }
        if (width === 390) await page.getByRole('button', { name: 'Переключить тему' }).click()
        else await page.getByRole('button', { name: 'Тёмная', exact: true }).click()
        if (width === 390) await page.getByRole('button', { name: 'Переключить тему' }).click()
        await page.locator('html[data-theme=dark]').waitFor()
        await assertCollapsed()
        await editor()
        if (width === 1440) {
          await page.getByTitle('Модель, усилие и аккаунт').click()
          const model = page.getByRole('dialog', { name: 'Модель, усилие и аккаунт' })
          await model.getByText('5 часов · 12% израсходовано').waitFor()
          await model.getByText('Неделя · 35% израсходовано').waitFor()
          await model.getByText('5 часов · 28% израсходовано').waitFor()
          await model.getByText('Неделя · 62% израсходовано').waitFor()
          await model.getByRole('button', { name: /^fixture-codex/ }).click()
          await model.waitFor({ state: 'hidden' })
          await page.getByText('Codex · Синтетический профиль', { exact: true }).waitFor()
          await initialMessage.waitFor()
          await page.getByRole('button', { name: 'Делегаты и детали чата' }).click()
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
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
          document.querySelector('.app-shell').scrollWidth <= innerWidth), true)
        assert.equal(await feed.evaluate(element => element.scrollWidth <= element.clientWidth), true)
        if (process.env.COCKPIT_SMOKE_SCREENSHOTS) await page.screenshot({ path: join('var', `smoke-${width}.png`) })
        assert.deepEqual(consoleErrors, [])
      } finally { await page.close() }
    })
  }
  await until(async () => (await readFile(`/proc/${server.pid}/task/${server.pid}/children`, 'utf8')).trim() === '')
  t.diagnostic(`release pid=${server.pid} after UI turns ${await memory()}`)
})
