import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { init } from '../src/install.js'
import { questions } from '../src/install-config.js'
import { prerequisites } from '../src/prerequisites.js'

test('real and dry init refuse identically for every prerequisite and a nonempty folder', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-prereq-'))
  try {
    await mkdir(join(root, 'skeleton'))
    const folder = join(root, 'instance')
    const failures = ['git --version', 'git config user.name', 'git config user.email', 'herdr --version', 'agent --version', 'copilot --version', 'node', 'folder']
    for (const failure of failures) {
      if (failure === 'folder') { await mkdir(folder); await writeFile(join(folder, 'existing'), 'work') }
      const results = []
      for (const dry of [false, true]) {
        const answers = ['nova', folder, 'cursor', 'copilot', '']
        results.push(await init(dry ? ['--dry-run'] : [], async () => answers.shift()!, root, (program, args) => {
          if (`${program} ${args.join(' ')}` === failure) throw new Error('missing')
          return 'present'
        }, root, failure === 'node' ? '23.0.0' : '24.0.0'))
      }
      expect(results[0]?.code, failure).toBe(1)
      expect(results[0]?.stderr, failure).toBe(results[1]?.stderr)
      expect(results[0]?.stderr).toContain('fix:')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('recall alone enables the memex prerequisite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-recall-'))
  try {
    const answers = ['nova', join(root, 'instance'), 'pi', '', '']
    const config = await questions(async () => answers.shift()!, root)
    const calls: string[] = []
    const run = (program: string) => { calls.push(program); if (program === 'memex') throw new Error('missing'); return 'ok' }
    await prerequisites(config, run, '26.0.0', root)
    expect(calls).not.toContain('memex')
    config.recall = true
    await expect(prerequisites(config, run, '26.0.0', root)).rejects.toThrow('memex')
  } finally { await rm(root, { recursive: true, force: true }) }
})
