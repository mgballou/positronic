import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const proof = join(root, 'scripts/live-systemd-lane-proof.mjs')

test('live lane proof Herdr stub reports a ready run pane', () => {
  const result = spawnSync(process.execPath, [proof, '--herdr-stub', '--session', 'proof', 'agent', 'get', 'proof-runner'], {
    encoding: 'utf8',
  })
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } })
})

test('live lane proof Herdr stub records the timer-delivered prompt', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-live-proof-'))
  const log = join(scratch, 'wake.log')
  try {
    const result = spawnSync(process.execPath, [proof, '--herdr-stub', '--session', 'proof', 'agent', 'prompt', 'proof-runner', 'run lane daily'], {
      encoding: 'utf8',
      env: { ...process.env, POSITRONIC_PROOF_LOG: log },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ result: {} })
    expect(await readFile(log, 'utf8')).toMatch(/agent prompt proof-runner run lane daily/)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})
