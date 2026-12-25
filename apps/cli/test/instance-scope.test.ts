import { expect, test, vi } from 'vitest'
import { questions } from '../src/install-config.js'
import { recall, scopeEnvironment } from '../src/instance-scope.js'
import { collect } from '../src/instance-scope.js'
import { installFixture } from './install-fixture.js'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { command } from '../src/command.js'
import { build } from 'esbuild'
import { mkdir, writeFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { readScopedText } from '@positronic/runtime'

test('scope is passed to scripts and recall never falls back to a default index', async () => {
  const answers = ['nova', '/tmp/nondefault-instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  config.scope.recall = '/tmp/nondefault-index'
  config.recall = true
  const run = vi.fn<typeof command>(() => JSON.stringify([
    { ts: '2026-11-03T00:00:00Z', project: 'positronic', role: 'user', text: 'result' },
  ]))
  expect(recall(config, 'query', run)).toContain('result')
  const prefix = ['search', '--no-update-check', '--non-interactive', '--root', '/tmp/nondefault-index']
  expect(run.mock.calls[0]?.[1]).toEqual([...prefix, '--mode', 'hybrid', '--format', 'json', '--full', '--limit', '12', 'query'])
  expect(run.mock.calls.map(([, args]) => args.slice(0, prefix.length))).toEqual([prefix, prefix])
  expect(scopeEnvironment(config).POSITRONIC_RECALL_ROOT).toBe('/tmp/nondefault-index')
  config.scope.recall = ''
  expect(() => recall(config, 'query', () => 'unsafe')).toThrow('scope.recall')
})

test('an installed collector in a non-default folder reads only its custom repositories and recall root', async () => {
  const fixture = await installFixture()
  try {
    await build({ entryPoints: ['packages/runtime/src/index.ts'], outfile: join(fixture.pkg, 'engine/runtime.mjs'), bundle: true, platform: 'node', format: 'esm' })
    expect((await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})).code).toBe(0)
    const config = await readConfig(fixture.folder)
    const wanted = join(fixture.root, 'work-repositories/wanted')
    const foreign = join(fixture.root, 'personal-repositories/foreign')
    for (const directory of [wanted, foreign]) await mkdir(join(directory, '.git'), { recursive: true })
    config.scope = { repos: [wanted], recall: join(fixture.root, 'separate-work-index'), vault: join(fixture.folder, 'vault') }
    await mkdir(config.scope.recall)
    await writeFile(join(config.scope.recall, 'entry'), 'work only')
    await writeConfig(config)
    expect(JSON.parse(collect(config, command, { PATH: process.env['PATH'], HOME: fixture.home })).repos).toEqual([await realpath(wanted)])
    expect(await readScopedText(config.scope, 'recall', join(config.scope.recall, 'entry'))).toBe('work only')
    await expect(readScopedText(config.scope, 'repos', join(foreign, '.git/config'))).rejects.toThrow('outside scope.repos')
  } finally { await fixture.close() }
})
