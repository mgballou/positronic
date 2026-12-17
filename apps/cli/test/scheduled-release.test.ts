import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { init } from '../src/install.js'
import { readConfig } from '../src/install-config.js'
import { latestNewerRc, updateBeforeScheduledRun } from '../src/scheduled-release.js'
import { installFixture } from './install-fixture.js'

const fixtures: Awaited<ReturnType<typeof installFixture>>[] = []
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.close() })

async function setup() {
  const fixture = await installFixture()
  fixtures.push(fixture)
  await writeFile(join(fixture.pkg, 'package.json'), JSON.stringify({ version: '0.1.0-rc.3', stamp: { commit: 'a'.repeat(40), branch: 'main', dirty: false, tag: 'v0.1.0-rc.3' } }))
  await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
  const candidate = join(fixture.root, 'candidate')
  await mkdir(candidate, { recursive: true })
  await cp(join(fixture.pkg, 'skeleton'), join(candidate, 'skeleton'), { recursive: true })
  await cp(join(fixture.pkg, 'skills'), join(candidate, 'skills'), { recursive: true })
  await mkdir(join(candidate, 'bin'), { recursive: true })
  await mkdir(join(candidate, 'engine'), { recursive: true })
  await writeFile(join(candidate, 'bin/positronic.mjs'), '#!/usr/bin/env node\n')
  await writeFile(join(candidate, 'package.json'), JSON.stringify({ version: '0.1.0-rc.4', stamp: { commit: 'b'.repeat(40), branch: 'main', dirty: false, tag: 'v0.1.0-rc.4' } }))
  const release = { tag_name: 'v0.1.0-rc.4', draft: false, prerelease: true, assets: [{ name: 'positronic-0.1.0-rc.4.tgz', browser_download_url: 'https://assets.invalid/rc4.tgz' }] }
  const fetch = async (input: RequestInfo | URL): Promise<Response> => String(input).includes('api.github.com')
    ? new Response(JSON.stringify([release]), { status: 200 })
    : new Response(new Uint8Array([1, 2, 3]), { status: 200 })
  const env = { HOME: fixture.home, XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_DATA_HOME: join(fixture.home, '.local/share'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
  return { fixture, candidate, release, fetch, env }
}

describe('automatic release refresh before a scheduled lane', () => {
  it('installs a newer published rc and passes it through doctor', async () => {
    const s = await setup()
    const result = await updateBeforeScheduledRun(s.fixture.folder, s.fixture.home, s.env, s.fixture.pkg, {
      fetch: s.fetch,
      command: s.fixture.run,
      active: async () => [],
      extract: async () => s.candidate,
      doctor: async (_folder, _home, _run, packaged) => ({ code: packaged === s.candidate ? 0 : 1, stdout: 'green config\n', stderr: '' }),
    })
    expect(result).toMatchObject({ changed: true, note: 'Automatic release update 0.1.0-rc.3 -> 0.1.0-rc.4; doctor passed.' })
    const config = await readConfig(s.fixture.folder)
    expect(config.runtime).toContain('/releases/0.1.0-rc.4/bin/positronic.mjs')
    expect(await readFile(config.runtime!, 'utf8')).toContain('node')
  })

  it('does nothing when there is no newer published rc', async () => {
    const s = await setup()
    const result = await updateBeforeScheduledRun(s.fixture.folder, s.fixture.home, s.env, s.fixture.pkg, {
      fetch: async input => String(input).includes('api.github.com')
        ? new Response(JSON.stringify([{ ...s.release, tag_name: 'v0.1.0-rc.3' }]), { status: 200 })
        : s.fetch(input),
      command: s.fixture.run,
      active: async () => [],
      extract: async () => s.candidate,
    })
    expect(result).toEqual({ changed: false })
    expect((await readConfig(s.fixture.folder)).runtime).toContain('/releases/0.1.0-rc.3/')
  })

  it('does not even look for a release while another run is live', async () => {
    const s = await setup()
    let fetched = false
    const result = await updateBeforeScheduledRun(s.fixture.folder, s.fixture.home, s.env, s.fixture.pkg, {
      fetch: async () => { fetched = true; throw new Error('network must not be used') },
      active: async () => [{ run: 'night-1', pid: 17 }],
    })
    expect(result).toEqual({ changed: false })
    expect(fetched).toBe(false)
    expect((await readConfig(s.fixture.folder)).runtime).toContain('/releases/0.1.0-rc.3/')
  })

  it('rolls back to the installed rc when doctor rejects the candidate', async () => {
    const s = await setup()
    let doctors = 0
    const result = await updateBeforeScheduledRun(s.fixture.folder, s.fixture.home, s.env, s.fixture.pkg, {
      fetch: s.fetch,
      command: s.fixture.run,
      active: async () => [],
      extract: async () => s.candidate,
      doctor: async () => ({ code: ++doctors === 1 ? 1 : 0, stdout: 'red config: invalid candidate\n', stderr: '' }),
    })
    expect(result.changed).toBe(false)
    expect(result.note).toContain('Automatic release 0.1.0-rc.4 failed; using 0.1.0-rc.3: red config')
    expect(doctors).toBe(1)
    const config = await readConfig(s.fixture.folder)
    expect(config.runtime).toContain('/releases/0.1.0-rc.3/bin/positronic.mjs')
    expect(await readFile(join(dirname(dirname(config.runtime!)), 'package.json'), 'utf8')).toContain('0.1.0-rc.3')
  })

  it('selects the numerically newest published rc and ignores drafts, stable releases and other bases', () => {
    const asset = (version: string) => [{ name: `positronic-${version}.tgz`, browser_download_url: `https://assets.invalid/${version}.tgz` }]
    expect(latestNewerRc([
      { tag_name: 'v0.1.0-rc.11', prerelease: true, assets: asset('0.1.0-rc.11') },
      { tag_name: 'v0.1.0-rc.12', prerelease: true, draft: true, assets: asset('0.1.0-rc.12') },
      { tag_name: 'v0.1.0', prerelease: false, assets: [] },
      { tag_name: 'v0.2.0-rc.1', prerelease: true, assets: asset('0.2.0-rc.1') },
    ], '0.1.0-rc.3')).toEqual({ tag: 'v0.1.0-rc.11', version: '0.1.0-rc.11', asset: 'https://assets.invalid/0.1.0-rc.11.tgz' })
  })
})
