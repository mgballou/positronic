import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../src/install-config.js'

const exec = promisify(execFile)
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))

it('lists all four work origins in the real status command', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-status-origins-'))
  const folder = join(home, 'instance')
  const fakeBin = join(home, 'bin')
  await Promise.all([mkdir(folder), mkdir(fakeBin)])
  const fakeHerdr = join(fakeBin, 'herdr')
  await writeFile(fakeHerdr, `#!/bin/sh
printf '%s\\n' '{"result":{"agent":{"pane_id":"fake-chat-pane"}}}'
`)
  await chmod(fakeHerdr, 0o755)
  const answers = ['status-origins', folder, 'codex', '', '']
  await writeConfig(await questions(async () => answers.shift()!, home))
  try {
    const { stdout } = await exec(tsx, [bin, 'status', '--folder', folder], {
      env: {
        ...process.env,
        HOME: home,
        PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
        XDG_STATE_HOME: join(home, 'state'),
      },
    })

    expect(stdout).toContain('origins: run, handoff, chat, ask')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 15_000)
