import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Command } from '../src/command.js'

export type InstallFixtureOptions = {
  /** The home folder's name, for a test of a path that needs quoting. */
  home?: string
  stamp?: { commit?: string; branch?: string; dirty?: boolean; tag?: string | null } | null
}

const DEFAULT_STAMP = {
  commit: '0123456789abcdef0123456789abcdef01234567',
  branch: 'main',
  dirty: false,
  tag: 'v0.1.0',
}

export async function installFixture(options?: InstallFixtureOptions) {
  const root = await mkdtemp(join(tmpdir(), 'positronic-install-'))
  const pkg = join(root, 'package')
  const home = join(root, options?.home ?? 'home')
  const folder = join(root, 'instance with spaces')
  await mkdir(home)
  await writeFile(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'fixture-account' }, projects: {} }, null, 2))
  await mkdir(join(pkg, 'skeleton'), { recursive: true })
  await cp(resolve('skeleton'), join(pkg, 'skeleton'), { recursive: true })
  await mkdir(join(pkg, 'bin'))
  await mkdir(join(pkg, 'engine'))
  await writeFile(join(pkg, 'bin/positronic.mjs'), '#!/usr/bin/env node\n')
  await cp(resolve('skills'), join(pkg, 'skills'), { recursive: true })
  const stamp = options?.stamp !== undefined ? options.stamp : DEFAULT_STAMP
  const manifest = {
    version: '0.1.0',
    ...(stamp ? { stamp } : {}),
  }
  await writeFile(join(pkg, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(pkg, 'skeleton/README.md'), 'Instance')
  const calls: string[][] = []
  const run: Command = (program, args) => {
    calls.push([program, ...args])
    if (program === 'herdr' && args.includes('create')) return '{"result":{"root_pane":{"pane_id":"w3:p6"}}}'
    if (program === 'herdr' && args.includes('list')) return '{"result":{"agents":[]}}'
    if (program === 'herdr' && args.includes('get')) {
      const name = args.at(-1) ?? 'nova'
      return JSON.stringify({ result: { agent: { name, agent: name.endsWith('-runner') ? 'claude' : 'codex', cwd: folder, interactive_ready: true, agent_status: 'idle' } } })
    }
    return 'present'
  }
  const ask = () => { const answers = ['nova', folder, 'codex', '', '']; return async () => answers.shift()! }
  return { root, pkg, home, folder, calls, run, ask, close: () => rm(root, { recursive: true, force: true }) }
}
