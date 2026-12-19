import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearProbeSnapshots, extractRemoteLog, probeProcess, sanitizeCommand } from '../src/core/process-probe.js'

test('sanitizeCommand hides tokens and heredoc bodies', () => {
  assert.equal(sanitizeCommand('ssh ds-web cat > a.py <<\'PY\'\nprint(1)'), 'ssh ds-web cat > a.py')
  assert.equal(sanitizeCommand('python3 run.py --token secret123 --ok'), 'python3 run.py --token *** --ok')
})

test('probeProcess detects active child process and reads latest agy step output', async () => {
  clearProbeSnapshots()
  const home = mkdtempSync(join(tmpdir(), 'probe-home-'))
  const nativeId = 'conv-test-1'
  const stepDir = join(home, '.gemini', 'antigravity-cli', 'brain', nativeId, '.system_generated', 'steps', '12')
  mkdirSync(stepDir, { recursive: true })
  const outPath = join(stepDir, 'output.txt')
  writeFileSync(outPath, 'Created At: 2026-12-07\n[16:06:14] log_ip progress: deleted_so_far=4010000\nLast progress: 2s ago\n')

  const child = spawn('sh', ['-c', 'sleep 3'], { stdio: 'ignore' })
  try {
    await new Promise(r => setTimeout(r, 80))
    const res = await probeProcess({
      key: 'chat-1:ticket-1',
      pid: process.pid,
      nativeId,
      home,
      startedAt: Date.now() - 5000
    })
    assert.equal(res.state, 'active')
    assert.ok(res.childCount >= 1)
    assert.equal(res.outputLine, '[16:06:14] log_ip progress: deleted_so_far=4010000')
    assert.ok(res.outputUpdatedAt && res.outputUpdatedAt > 0)
  } finally {
    child.kill('SIGKILL')
    rmSync(home, { recursive: true, force: true })
  }
})

test('extractRemoteLog parses ssh host and safe log path', () => {
  assert.deepEqual(
    extractRemoteLog('ssh -o ConnectTimeout=8 -o BatchMode=yes ds-web \'LOG="/root/ds-support-backup-20261207/cleanup-20261207.log"\''),
    { host: 'ds-web', logPath: '/root/ds-support-backup-20261207/cleanup-20261207.log' }
  )
  assert.equal(extractRemoteLog('python3 local.py /tmp/a.log'), null)
  assert.equal(extractRemoteLog('ssh ds-web ls /etc/passwd'), null)
})

test('probeProcess reports idle when no pid is present', async () => {
  clearProbeSnapshots()
  const res = await probeProcess({ key: 'chat-2:ticket-2', pid: null })
  assert.equal(res.state, 'idle')
  assert.equal(res.childCount, 0)
  assert.equal(res.leafCommand, null)
})
