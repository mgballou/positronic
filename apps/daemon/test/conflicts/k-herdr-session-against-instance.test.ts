/**
 * Conflict row K: the daemon refuses an instance config with no Herdr
 * session before its process can invoke Herdr's default session.
 */

import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../../cli/src/install-config.js'

it('K: real daemon entry rejects a missing session before invoking Herdr', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-no-session-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const bin = join(scratch, 'bin')
  const calls = join(scratch, 'herdr-calls')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(bin)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const configPath = join(folder, 'positronic.config.json')
  const value = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
  delete value['session']
  await writeFile(configPath, `${JSON.stringify(value)}\n`)
  const herdr = join(bin, 'herdr')
  await writeFile(herdr, '#!/bin/sh\nprintf called >> "$HERDR_CALLS"\nexit 97\n')
  await chmod(herdr, 0o755)

  const child = spawn(process.execPath, [
    join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
    new URL('../../src/bin.ts', import.meta.url).pathname,
    '--config', folder, '--lane', 'night', '--run', 'no-session',
  ], {
    env: {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      HERDR_CALLS: calls,
      XDG_STATE_HOME: join(scratch, 'state'),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })

  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('Daemon did not refuse the invalid config within 15 seconds'))
      }, 15_000)
      child.once('error', reject)
      child.once('exit', (code) => {
        clearTimeout(timeout)
        resolve(code)
      })
    })

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('Invalid session')
    expect(await readFile(calls, 'utf8').catch(() => '')).toBe('')
  } finally {
    child.kill('SIGKILL')
    await rm(scratch, { recursive: true, force: true })
  }
})
