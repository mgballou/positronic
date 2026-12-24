import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

import { questions, writeConfig } from '../src/install-config.js'

it('prints the newest Markdown or the selected HTML path within the instance', async () => {
  const home = await mkdtemp(join(tmpdir(), 'recap-command-'))
  const dir = join(home, 'positronic', 'nova', 'recaps')
  const recap = (...args: string[]) => spawnSync(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('../src/bin.ts', import.meta.url)), 'recap', ...args,
  ], { encoding: 'utf8', env: { HOME: home, XDG_STATE_HOME: home, POSITRONIC_INSTANCE: 'nova' } })
  try {
    await mkdir(dir, { recursive: true })
    expect(recap().status).toBe(1)
    for (const run of ['z-old', 'a-new']) {
      for (const extension of ['md', 'html']) {
        const path = join(dir, run + '.' + extension)
        await writeFile(path, run + '\n')
        if (run === 'z-old') await utimes(path, 1, 1)
      }
    }
    expect(recap().stdout).toBe('a-new\n')
    expect(recap('--path').stdout).toBe(join(dir, 'a-new.html') + '\n')
    expect(recap('z-old').stdout).toBe('z-old\n')
    expect(recap('z-old', '--path').stdout).toBe(join(dir, 'z-old.html') + '\n')
    expect(recap('../outside').status).toBe(2)
    expect(recap('missing').status).toBe(1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it.each(['explicit folder', 'current folder'])('resolves the instance from the %s', async mode => {
  const home = await mkdtemp(join(tmpdir(), 'recap-folder-'))
  const folder = join(home, 'instance')
  const dir = join(home, 'positronic', 'nova', 'recaps')
  try {
    await mkdir(folder)
    await mkdir(dir, { recursive: true })
    const answers = ['nova', folder, 'codex', '', '']
    await writeConfig(await questions(async () => answers.shift()!, home))
    await writeFile(join(dir, 'current.md'), '# Current recap\n')
    const args = mode === 'explicit folder' ? ['--folder', folder] : []
    const result = spawnSync(process.execPath, [
      '--import', import.meta.resolve('tsx'),
      fileURLToPath(new URL('../src/bin.ts', import.meta.url)), 'recap', ...args,
    ], {
      cwd: mode === 'current folder' ? folder : process.cwd(),
      encoding: 'utf8',
      env: { HOME: home, XDG_STATE_HOME: home, ...(args.length > 0 ? { POSITRONIC_INSTANCE: 'different' } : {}) },
    })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('# Current recap\n')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
