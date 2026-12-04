import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uYAAAAASUVORK5CYII=', 'base64')
export const fixture = resolve('tests/fixtures/fake-agy.mjs')
export async function scratch() {
  const root = resolve('var/tests')
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'run-'))
  return { directory, clean: () => rm(directory, { recursive: true, force: true }) }
}
export async function until(fn, ms = 5000) {
  const deadline = Date.now() + ms
  do {
    const result = await fn()
    if (result) return result
    await sleep(25)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for fixture state')
}
