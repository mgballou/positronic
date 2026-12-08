import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, test } from 'vitest'
import type { Command } from '../src/command.js'
import { doctor } from '../src/doctor.js'
import { buildAge } from '../src/doctor-build-age.js'
import { init } from '../src/install.js'
import { installFixture } from './install-fixture.js'

const stamp = { commit: 'a'.repeat(40), branch: 'main', dirty: false, tag: null }
const refuses: Command = () => { throw new Error('no such ref') }

/** Runs a printed fix in a real shell, with `git` and `node` stubbed to record each argument. */
async function pasted(root: string, line: string): Promise<string[][]> {
  const tools = join(root, 'tools')
  const log = join(root, 'calls')
  await mkdir(tools, { recursive: true })
  for (const tool of ['git', 'node']) {
    await writeFile(join(tools, tool), `#!/bin/sh\n{ printf '%s\\n' ${tool} "$@"; printf '\\036\\n'; } >> "$CALLS"\n`)
    await chmod(join(tools, tool), 0o700)
  }
  await writeFile(log, '')
  execFileSync('/bin/sh', ['-c', line], { cwd: root, env: { PATH: `${tools}${delimiter}${process.env.PATH ?? ''}`, CALLS: log }, timeout: 30000 })
  return (await readFile(log, 'utf8')).split('\x1e\n').filter(Boolean).map(call => call.trimEnd().split('\n'))
}

test('the fixes for a stale build can be pasted when the checkout path holds spaces and quotes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-findings-'))
  try {
    const checkout = join(root, "my checkout's $HOME")
    const rebuild = buildAge({ ...stamp, branch: 'feat/side' }, checkout, {}, refuses).fix
    expect(await pasted(root, rebuild.replace('<folder>', 'instance'))).toEqual([
      ['git', '-C', checkout, 'switch', 'main'],
      ['git', '-C', checkout, 'pull', '--ff-only'],
      ['node', `${checkout}/scripts/build-release.mjs`],
      ['node', `${checkout}/dist/package/bin/positronic.mjs`, 'upgrade', '--folder', 'instance', '--apply'],
    ])
    const fetch = buildAge(stamp, checkout, {}, refuses).fix
    expect(await pasted(root, fetch.split(', then ')[0]!)).toEqual([['git', '-C', checkout, 'fetch', 'origin']])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('no config key allows a development build: the strict config refuses one first', async () => {
  const fixture = await installFixture({ stamp: { ...stamp } })
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const path = join(fixture.folder, 'positronic.config.json')
    const before = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(before.stdout).toContain('green config\n')
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')) as object, allowDevBuild: true }))
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toMatch(/^red config: Error: Invalid config/)
    expect(result.stdout).not.toContain('stamp')
  } finally { await fixture.close() }
})

test('an untagged build of main whose checkout nobody named is refused, since its age cannot be known', () => {
  const age = buildAge(stamp, null, {}, refuses)
  expect(age.refusal).toBe(`development build of main at ${'a'.repeat(12)}: doctor cannot tell whether main has moved since without the checkout it was built from`)
  expect(age.fix).toBe('export POSITRONIC_DEV_SOURCE=<checkout> to name it, then repeat positronic doctor')
})
