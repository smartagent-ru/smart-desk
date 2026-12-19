import assert from 'node:assert/strict'
import { readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  AGY_PROXY_ENV_KEYS,
  agyProxyEnv,
  getAgyProxyForAccount,
  resolveAgyAccountName
} from '../src/core/agy-proxy.js'
import type { Profile } from '../src/core/config.js'
import { AgyDriver } from '../src/drivers/agy.js'
import type { DriverEvent } from '../src/drivers/types.js'
import { fixture, scratch } from './helpers.mjs'

type LoggedEnv = Record<string, string | null>

function makeAgyProfile(cwd: string, home: string, envLog: string): Profile {
  return {
    id: 'agy-test',
    label: 'AGY Test',
    driver: 'agy',
    models: [{ id: 'fixture-model' }],
    cwd,
    model: 'fixture-model',
    env: { HOME: home, FAKE_ENV_LOG: envLog },
    args: []
  }
}

async function runSingleTurn(driver: AgyDriver, profile: Profile, text: string) {
  const session = await driver.open({ chatId: 'chat-proxy-test', profile, cwd: profile.cwd, generation: 1 })
  try {
    const turnDone = (async () => {
      for await (const event of session.events) {
        if (event.type === 'turnEnd') return event
      }
      throw new Error('session stream ended without turnEnd')
    })()
    await session.send({
      id: `turn-${Date.now()}`,
      text,
      attachments: [],
      quote: null,
      goal: null,
      context: null
    })
    const end = await turnDone as Extract<DriverEvent, { type: 'turnEnd' }>
    assert.equal(end.outcome, 'completed')
  } finally {
    await session.close()
  }
}

function setTempProxiesPath(t: TestContext, path: string | undefined) {
  const prevPath = process.env.AGY_PROXIES_PATH
  const prevFile = process.env.AGY_PROXIES_FILE
  if (path === undefined) delete process.env.AGY_PROXIES_PATH
  else process.env.AGY_PROXIES_PATH = path
  delete process.env.AGY_PROXIES_FILE
  t.after(() => {
    if (prevPath === undefined) delete process.env.AGY_PROXIES_PATH
    else process.env.AGY_PROXIES_PATH = prevPath
    if (prevFile === undefined) delete process.env.AGY_PROXIES_FILE
    else process.env.AGY_PROXIES_FILE = prevFile
  })
}

test('resolveAgyAccountName matches agy_proxy.py rules', () => {
  assert.equal(resolveAgyAccountName({ home: '/var/lib/agy-accounts/m095' }), 'm095')
  assert.equal(resolveAgyAccountName({ home: '/var/lib/agy-accounts/u5336/' }), 'u5336')
  assert.equal(resolveAgyAccountName({ home: '/var/lib/agy-accounts/345/nested' }), '345')
  assert.equal(resolveAgyAccountName({ home: '/root' }), 'main')
  assert.equal(resolveAgyAccountName({ home: '/root/' }), 'main')
  assert.equal(resolveAgyAccountName({ account: '635', home: '/var/lib/agy-accounts/m095' }), '635')
  assert.equal(resolveAgyAccountName({ home: '/tmp/other-home' }), '')
  assert.equal(resolveAgyAccountName({}), '')
})

test('agyProxyEnv resolves active entries, skips disabled, and tolerates missing or broken files', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const proxiesFile = join(directory, 'agy-proxies.json')
  const urlActive = 'http://synth_user:synth_pass@198.51.100.10:8080'
  const urlDisabled = 'http://synth_user:synth_pass@198.51.100.11:8080'

  await writeFile(proxiesFile, JSON.stringify({
    proxies: {
      p_disabled: {
        assigned_account: 'm095',
        status: 'disabled',
        host: '198.51.100.11',
        port: 8080,
        protocol: 'http',
        url: urlDisabled
      },
      p_active: {
        assigned_account: 'm095',
        status: 'active',
        host: '198.51.100.10',
        port: 8080,
        protocol: 'http',
        url: urlActive
      },
      p_only_disabled: {
        assigned_account: 'u5336',
        status: 'DISABLED',
        url: urlDisabled
      }
    }
  }))

  const info = getAgyProxyForAccount({ home: '/var/lib/agy-accounts/m095', proxiesPath: proxiesFile })
  assert.deepEqual(info, {
    id: 'p_active',
    hostPort: '198.51.100.10:8080',
    url: urlActive,
    protocol: 'http'
  })

  const env = agyProxyEnv({ home: '/var/lib/agy-accounts/m095', proxiesPath: proxiesFile, env: { NO_PROXY: 'internal.local,localhost' } })
  for (const key of AGY_PROXY_ENV_KEYS) {
    assert.equal(env[key], urlActive)
  }
  assert.equal(env.NO_PROXY, env.no_proxy)
  for (const host of [
    'internal.local', 'localhost', '127.0.0.1', '127.0.0.2', '::1', '127.0.0.0/8',
    '188.40.237.159', '.local', 'api.telegram.org', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
    'cockpit.aidevtime.com', 'lite.cockpit.aidevtime.com', 'aidevtime.com', '.aidevtime.com'
  ]) {
    assert.ok(env.NO_PROXY.split(',').includes(host), `expected ${host} in NO_PROXY: ${env.NO_PROXY}`)
    assert.ok(env.no_proxy.split(',').includes(host), `expected ${host} in no_proxy: ${env.no_proxy}`)
  }
  assert.equal(env.NO_PROXY.split(',').filter(x => x === 'localhost').length, 1)
  assert.equal(Object.keys(env).length, 8)

  assert.deepEqual(agyProxyEnv({ home: '/var/lib/agy-accounts/u5336', proxiesPath: proxiesFile }), {})
  assert.deepEqual(agyProxyEnv({ home: '/var/lib/agy-accounts/unknown', proxiesPath: proxiesFile }), {})
  assert.deepEqual(agyProxyEnv({ home: '/var/lib/agy-accounts/m095', proxiesPath: join(directory, 'missing.json') }), {})

  const brokenFile = join(directory, 'broken.json')
  await writeFile(brokenFile, '{not valid json')
  assert.deepEqual(agyProxyEnv({ home: '/var/lib/agy-accounts/m095', proxiesPath: brokenFile }), {})
})

test('AgyDriver passes all 6 proxy env vars to fake-agy for active account and skips disabled', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const proxiesFile = join(directory, 'agy-proxies.json')
  const envLog = join(directory, 'env.ndjson')
  const proxyUrl = 'http://fakeuser:fakepass@198.51.100.20:3128'

  await writeFile(proxiesFile, JSON.stringify({
    proxies: {
      isp_m095: {
        assigned_account: 'm095',
        status: 'active',
        url: proxyUrl
      },
      isp_u5336: {
        assigned_account: 'u5336',
        status: 'disabled',
        url: 'http://fakeuser:fakepass@198.51.100.21:3128'
      }
    }
  }))
  setTempProxiesPath(t, proxiesFile)

  const driver = new AgyDriver(fixture)

  await runSingleTurn(driver, makeAgyProfile(directory, '/var/lib/agy-accounts/m095', envLog), 'hello active')
  await runSingleTurn(driver, makeAgyProfile(directory, '/var/lib/agy-accounts/u5336', envLog), 'hello disabled')
  await runSingleTurn(driver, makeAgyProfile(directory, '/var/lib/agy-accounts/345', envLog), 'hello unmatched')

  const rows = (await readFile(envLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as LoggedEnv)
  assert.equal(rows.length, 3)

  for (const key of AGY_PROXY_ENV_KEYS) {
    assert.equal(rows[0][key], proxyUrl, `expected ${key} to be set for active m095`)
    assert.equal(rows[1][key], null, `expected ${key} to be unset for disabled u5336`)
    assert.equal(rows[2][key], null, `expected ${key} to be unset for unmatched 345`)
  }
})

test('AgyDriver handles missing AGY_PROXIES_PATH cleanly without failing launch', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const envLog = join(directory, 'env.ndjson')
  setTempProxiesPath(t, join(directory, 'does-not-exist.json'))

  const driver = new AgyDriver(fixture)
  await runSingleTurn(driver, makeAgyProfile(directory, '/var/lib/agy-accounts/m095', envLog), 'hello missing file')

  const rows = (await readFile(envLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as LoggedEnv)
  assert.equal(rows.length, 1)
  for (const key of AGY_PROXY_ENV_KEYS) {
    assert.equal(rows[0][key], null)
  }
})

test('AgyDriver picks up agy-proxies.json updates (mtime) on next launch without restart', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const proxiesFile = join(directory, 'agy-proxies.json')
  const envLog = join(directory, 'env.ndjson')
  const urlV1 = 'http://user1:pass1@198.51.100.30:8000'
  const urlV2 = 'http://user2:pass2@198.51.100.31:8000'

  await writeFile(proxiesFile, JSON.stringify({
    proxies: {
      isp_345: {
        assigned_account: '345',
        status: 'active',
        url: urlV1
      }
    }
  }))
  const t1 = new Date(Date.now() - 5000)
  await utimes(proxiesFile, t1, t1)
  setTempProxiesPath(t, proxiesFile)

  const driver = new AgyDriver(fixture)
  const profile = makeAgyProfile(directory, '/var/lib/agy-accounts/345', envLog)

  // First launch sees v1
  await runSingleTurn(driver, profile, 'launch 1')

  // Update file with a new URL and newer mtime (same AgyDriver instance, no restart)
  await writeFile(proxiesFile, JSON.stringify({
    proxies: {
      isp_345: {
        assigned_account: '345',
        status: 'active',
        url: urlV2
      }
    }
  }))
  const t2 = new Date(Date.now() + 1000)
  await utimes(proxiesFile, t2, t2)

  // Second launch sees v2
  await runSingleTurn(driver, profile, 'launch 2')

  // Disable proxy and advance mtime
  await writeFile(proxiesFile, JSON.stringify({
    proxies: {
      isp_345: {
        assigned_account: '345',
        status: 'disabled',
        url: urlV2
      }
    }
  }))
  const t3 = new Date(Date.now() + 2000)
  await utimes(proxiesFile, t3, t3)

  // Third launch has no proxy vars
  await runSingleTurn(driver, profile, 'launch 3')

  const rows = (await readFile(envLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as LoggedEnv)
  assert.equal(rows.length, 3)
  for (const key of AGY_PROXY_ENV_KEYS) {
    assert.equal(rows[0][key], urlV1)
    assert.equal(rows[1][key], urlV2)
    assert.equal(rows[2][key], null)
  }
})
