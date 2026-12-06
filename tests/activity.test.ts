import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateProgress, formatToolActivity } from '../src/core/activity.js'

test('tool activity names and details are localized', () => {
  const cases: [string[], Record<string, unknown> | string, string][] = [
    [['Read', 'read_file', 'view_file'], { file_path: '/workspace/src/main.tsx' }, 'Читает файл main.tsx'],
    [['Edit', 'edit_file', 'replace_file_content', 'multi_replace_file_content'], { TargetFile: 'src/ui.tsx' }, 'Правит файл ui.tsx'],
    [['Write', 'write_file', 'write_to_file'], 'src/output.json', 'Записывает файл output.json'],
    [['Bash', 'run_command', 'exec_command', 'shell'], { command: 'npm run build\nnpm test' }, 'Выполняет команду: npm run build npm test'],
    [['Grep', 'grep_search', 'Glob', 'find_by_name', 'list_dir'], { pattern: '*.ts' }, 'Ищет в коде: *.ts'],
    [['WebSearch', 'search_web', 'WebFetch'], { query: 'документация' }, 'Ищет в интернете: документация'],
    [['Agent', 'invoke_subagent'], { Role: 'проверка сборки' }, 'Запускает помощника: проверка сборки']
  ]
  for (const [names, input, expected] of cases) {
    for (const name of names) assert.equal(formatToolActivity(name, input), expected, name)
  }
  assert.equal(formatToolActivity('Read'), 'Читает файл')
  assert.equal(formatToolActivity('list_dir', { path: 'src/ui/' }), 'Ищет в коде: ui')
  assert.equal(formatToolActivity('WebFetch', { url: 'https://example.test/docs' }), 'Ищет в интернете: https://example.test/docs')
  assert.equal(formatToolActivity('Agent', { description: 'Проверка', Role: '' }), 'Запускает помощника: Проверка')
  assert.equal(formatToolActivity('fixture_tool'), 'Выполняет: fixture_tool')
  assert.equal(formatToolActivity('Bash', { toolSummary: 'Собирает проект', description: 'Сборка', command: 'npm run build' }),
    'Выполняет команду: npm run build')
  assert.equal(formatToolActivity('Bash', { description: 'Сборка', command: 'npm run build' }), 'Выполняет команду: npm run build')
  assert.equal(formatToolActivity('Bash', { toolSummary: 'Собирает проект' }), 'Выполняет команду: Собирает проект')
  assert.equal(formatToolActivity('Bash', 'x'.repeat(400)), 'Выполняет команду: ' + 'x'.repeat(320))
  const command = 'npm run build\nnpm test -- ' + 'x'.repeat(180)
  assert.equal(formatToolActivity('Bash', { command, toolSummary: 'Сборка' }, true), 'Выполняет команду: ' + command)
  assert.equal(formatToolActivity('Read', { file_path: '/workspace/src/main.tsx' }, true), 'Читает файл /workspace/src/main.tsx')
})

test('progress estimate grows with time and steps and stays within the running range', () => {
  const at = (elapsedMs: number, stepCount = 0, action = 'Думает…') => estimateProgress({ elapsedMs, stepCount, action })
  assert.equal(at(-500), 6)
  assert.equal(at(0), 6)
  assert.equal(at(0, 0, 'Пишет ответ…'), 82)
  assert.ok(at(45_000) > at(1_000))
  assert.ok(at(1_000, 3) > at(1_000, 2))
  assert.ok(at(45_000, 20) > at(45_000, 6))
  assert.ok(at(45_000, 20) <= 96)
  assert.ok(at(45_000, 3, 'Пишет ответ…') > at(1_000, 3, 'Пишет ответ…'))
  assert.equal(at(600_000, 20, 'Пишет ответ…'), 96)

  for (const action of ['Думает…', 'Выполняет команду: npm test', 'Пишет ответ…']) {
    for (let steps = 0; steps <= 8; steps++) {
      let previous = 6
      for (let elapsed = 0; elapsed <= 600_000; elapsed += 500) {
        const pct = at(elapsed, steps, action)
        assert.ok(pct >= previous && pct <= 96)
        assert.ok(at(elapsed, steps + 1, action) >= pct)
        previous = pct
      }
    }
  }
})
