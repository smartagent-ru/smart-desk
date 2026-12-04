import { constants } from 'node:fs'
import { access, mkdir, open, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { delimiter, join, resolve, sep } from 'node:path'
import { AgyDriver } from '../drivers/agy.js'
import { loadConfig } from '../core/config.js'
import { openDb } from '../storage/db.js'

async function findBinary(name: string) {
  const candidates = name.includes(sep) ? [resolve(name)] :
    (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(directory => join(directory, name))
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return true
    } catch { /* check the next PATH entry */ }
  }
  return false
}

async function doctor() {
  const config = loadConfig()
  const db = openDb(':memory:')
  db.close()
  console.log(`PASS Node ${process.versions.node}, node:sqlite, config`)
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
  const file = join(config.dataDir, `.doctor-${randomUUID()}`)
  try {
    const handle = await open(file, 'wx', 0o600)
    await handle.close()
  } finally { await rm(file, { force: true }) }
  console.log('PASS data_dir is writable')
  for (const [name, binary] of Object.entries(config.binaries)) {
    const exists = await findBinary(binary)
    if (name === 'agy' && !exists) throw new Error('agy executable was not found')
    console.log(exists ? `PASS ${name} executable` : `INFO ${name} executable optional for Stage 1`)
  }
  for (const profile of Object.values(config.profiles)) {
    await access(profile.cwd, constants.R_OK | constants.X_OK)
    await new AgyDriver(config.binaries.agy).probe(profile)
  }
  for (const source of config.sources) {
    await access(source.file, constants.R_OK)
    if (source.attachmentRoot) await access(source.attachmentRoot, constants.R_OK | constants.X_OK)
  }
  console.log(`PASS agy stream-json and resume flags, ${config.sources.length} import sources; no model calls`)
}

doctor().catch(error => {
  console.error(`FAIL ${error instanceof Error ? error.message : 'configuration error'}`)
  process.exitCode = 1
})
