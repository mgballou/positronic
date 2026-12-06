import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test('dry release packs engine, CLI, skeleton and both plugins at one version', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'positronic-release-'))
  try {
    execFileSync('node', ['scripts/build-release.mjs'], { env: { ...process.env, RELEASE_TAG: 'v0.1.0' }, timeout: 60000 })
    execFileSync('tar', ['-xzf', 'dist/positronic-0.1.0.tgz', '-C', directory], { timeout: 10000 })
    const manifest = JSON.parse(await readFile(join(directory, 'package/package.json'), 'utf8'))
    expect(manifest.version).toBe('0.1.0')
    // the packed range is the CLI's own, and every bundle targets its floor.
    expect(manifest.engines).toEqual({ node: '>=24 <27' })
    const floor = /^>=(\d+) /.exec(manifest.engines.node)![1]
    const targets = [...(await readFile('scripts/build-release.mjs', 'utf8')).matchAll(/target: '([^']+)'/g)].map(match => match[1])
    expect(targets.length).toBeGreaterThan(0)
    expect(new Set(targets)).toEqual(new Set([`node${floor}`]))
    expect(await readFile(join(directory, 'package/LICENSE'), 'utf8')).toContain('Version 2.0, January 2004')
    expect(manifest.license).toBe('Apache-2.0')
    const tags = execFileSync('git', ['tag', '--points-at', 'HEAD'], { encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean)
    expect(manifest.stamp).toMatchObject({
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      branch: expect.any(String),
      dirty: expect.any(Boolean),
    })
    expect(tags.length ? tags : [null]).toContain(manifest.stamp.tag)
    for (const command of ['', 'init', 'doctor', 'start', 'upgrade', 'lane', 'schedule']) {
      expect(execFileSync('node', [join(directory, 'package/bin/positronic.mjs'), ...command ? [command] : [], '--help'], { encoding: 'utf8', timeout: 10000 })).toContain('usage: positronic')
    }
    for (const file of ['bin/positronic.mjs', 'catalogs/zai.json', 'engine/deciding.mjs', 'skeleton/README.md', 'skills/README.md']) expect(await readFile(join(directory, 'package', file), 'utf8')).not.toBe('')
    for (const channel of ['claude-plugin', 'agent-plugin']) {
      const manifestPath = channel === 'claude-plugin' ? './.claude-plugin/plugin.json' : './plugin.json'
      const plugin = JSON.parse(execFileSync('tar', ['-xOf', `dist/positronic-${channel}-0.1.0.tgz`, manifestPath], { encoding: 'utf8', timeout: 10000 }))
      expect(plugin.version).toBe(manifest.version)
      expect(execFileSync('tar', ['-xOf', `dist/positronic-${channel}-0.1.0.tgz`, './LICENSE'], { encoding: 'utf8', timeout: 10000 })).toContain('Version 2.0, January 2004')
      const skill = execFileSync('tar', ['-xOf', `dist/positronic-${channel}-0.1.0.tgz`, './skills/asking-positronic/SKILL.md'], { encoding: 'utf8', timeout: 10000 })
      expect(skill).toContain('name: asking-positronic')
      expect(skill).not.toContain('@NAME@')
    }
    expect(() => execFileSync('node', ['scripts/build-release.mjs'], { env: { ...process.env, RELEASE_TAG: 'v9.0.0' }, timeout: 10000, stdio: 'pipe' })).toThrow()
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 90000)
