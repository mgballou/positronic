import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, cp, mkdir, writeFile } from 'node:fs/promises'
import { accessSync, constants } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

import { expect, test } from 'vitest'

import { repository } from '@positronic/runtime'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { readInstanceList } from '../src/instance-list.js'
import { installFixture } from './install-fixture.js'

function executablePath(program: string): string {
  const candidates = program.includes('/') ? [resolve(program)] :
    (process.env['PATH'] ?? '').split(delimiter).map(directory => resolve(directory, program))
  return candidates.find(candidate => {
    try { accessSync(candidate, constants.X_OK); return true } catch { return false }
  }) ?? program
}

// The fixture persists this as recall.memex.binary, which requires an absolute path.
const memex = executablePath(process.env['POSITRONIC_MEMEX_BINARY'] ?? 'memex')
const probe = spawnSync(memex, ['--version'], { encoding: 'utf8', timeout: 10_000 })
const version = /^memex (\d+)\.(\d+)\.(\d+)/.exec(probe.stdout ?? '')
const hasSupportedMemex = probe.status === 0 && version !== null
  && (Number(version[1]) > 0 || Number(version[2]) > 32 || (Number(version[2]) === 32 && Number(version[3]) >= 0))

type ClientScopeFixture = {
  fixture: Awaited<ReturnType<typeof installFixture>>
  clientFolder: string
  businessFolder: string
  env: NodeJS.ProcessEnv
}

type PositronicCommand = (args: string[]) => string

async function installClientInstances(fixture: ClientScopeFixture['fixture']): Promise<ClientScopeFixture> {
  const clientFolder = join(fixture.root, 'acme')
  const businessFolder = join(fixture.root, 'business')
  const herdrBin = join(fixture.root, 'bin')
  const herdrLog = join(fixture.root, 'herdr-args')
  const env = {
    ...process.env,
    HOME: fixture.home,
    XDG_CONFIG_HOME: join(fixture.home, '.config'),
    XDG_DATA_HOME: join(fixture.home, '.local/share'),
    XDG_STATE_HOME: join(fixture.home, '.local/state'),
    HERDR_LOG: herdrLog,
    PATH: `${herdrBin}:${process.env['PATH'] ?? ''}`,
  }
  const folders = new Map<string, string>()
  const run = (program: string, args: string[], cwd?: string, commandEnv?: Readonly<Record<string, string | undefined>>): string => {
    if (program === 'herdr' && args.includes('agent') && args.includes('list')) return JSON.stringify({ result: { agents: [] } })
    if (program === 'herdr' && args.includes('agent') && args.includes('get')) {
      const name = args.at(-1)!
      return JSON.stringify({ result: { agent: { name, agent: 'codex', cwd: folders.get(name) ?? cwd, interactive_ready: true, agent_status: 'idle' } } })
    }
    return fixture.run(program, args, cwd, commandEnv)
  }
  const install = async (name: string, folder: string) => {
    folders.set(name, folder)
    const answers = [name, folder, 'codex', '', '']
    const result = await init([], async () => answers.shift()!, fixture.home, run, fixture.pkg, '24.0.0', env)
    if (result.code !== 0) throw new Error(JSON.stringify(result))
  }

  await mkdir(herdrBin)
  await writeFile(join(herdrBin, 'herdr'), '#!/bin/sh\nprintf \'%s\\0\' "$@" >> "$HERDR_LOG"\n')
  await chmod(join(herdrBin, 'herdr'), 0o700)
  await writeFile(herdrLog, '')
  await install('acme', clientFolder)
  await install('business', businessFolder)

  const listPath = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
  const list = await readInstanceList(fixture.home, env)
  await repository('instanceList').write(listPath, {
    ...list,
    instances: list.instances.map(instance => instance.name === 'business'
      ? { ...instance, asks: { from: ['acme'] } }
      : instance),
  })
  return { fixture, clientFolder, businessFolder, env }
}

async function indexFixtureConversations(context: ClientScopeFixture): Promise<{ runPositronic: PositronicCommand; recallRoot: string; indexed: Array<{ text?: string; source_path?: string; project?: string }> }> {
  const { fixture, businessFolder, env } = context
  const recallRoot = join(fixture.root, 'business-index')
  const claude = join(fixture.root, 'claude-projects')
  const transcriptFixtures = resolve(import.meta.dirname, 'fixtures/client-recall')
  for (const project of ['acme', 'globex', 'shared', 'internal']) {
    const projectDir = join(claude, `-work-${project}`)
    await mkdir(projectDir, { recursive: true })
    await cp(join(transcriptFixtures, `${project}.jsonl`), join(projectDir, `${project}.jsonl`))
  }

  const business = await readConfig(businessFolder)
  business.scope.recall = recallRoot
  business.recall = {
    memex: {
      root: recallRoot, binary: memex, claude, clis: [], exclude: [], embeddings: false,
      clientTags: { acme: 'acme', globex: 'globex' }, shared: ['shared'],
      schedule: { every: 'day', hour: 18 },
    },
  }
  await writeConfig(business)
  const persistedBusiness = await readConfig(businessFolder)
  expect(typeof persistedBusiness.recall).toBe('object')
  if (typeof persistedBusiness.recall !== 'object') throw new Error('business recall config did not persist')
  expect(persistedBusiness.recall.memex.clientTags).toEqual({ acme: 'acme', globex: 'globex' })

  const root = resolve(import.meta.dirname, '../../..')
  const tsx = join(root, 'node_modules/tsx/dist/cli.mjs')
  const entry = join(root, 'apps/cli/src/bin.ts')
  const runPositronic = (args: string[]) => execFileSync(process.execPath, [tsx, entry, ...args], {
    cwd: root, env, encoding: 'utf8', timeout: 180_000,
  })

  runPositronic(['recall', 'index', '--folder', businessFolder])
  const completeIndex = execFileSync(memex, [
    'search', '--root', recallRoot, '--mode', 'lexical', '--format', 'json', '--full', '--limit', '100', 'Quarterly account summary',
  ], { cwd: root, env, encoding: 'utf8', timeout: 30_000 })
  const indexed = JSON.parse(completeIndex) as Array<{ text?: string; source_path?: string; project?: string }>
  expect(indexed.some(hit => hit.text?.includes('GLOBEX-CLIENT-RECORD'))).toBe(true)
  expect(indexed.some(hit => hit.text?.includes('INTERNAL-ONLY-RECORD'))).toBe(true)
  expect(indexed.every(hit => hit.source_path !== undefined)).toBe(true)
  return { runPositronic, recallRoot, indexed }
}

async function assertAskScopedResults(context: ClientScopeFixture, runPositronic: PositronicCommand): Promise<void> {
  const askOutput = runPositronic([
    'ask', '--folder', context.clientFolder, '--to', 'business', '--message', 'Please summarize the quarterly account summary.',
  ])
  const askId = askOutput.trim()
  expect(askId).toMatch(/^[A-Za-z0-9_-]+$/)
  const scopedOutput = runPositronic([
    'recall', '--folder', context.businessFolder, '--ask-id', askId, '--limit', '20', '--json', 'Quarterly account summary',
  ])
  const scoped = JSON.parse(scopedOutput) as Array<{ text?: string; snippet?: string; project?: string; source_path?: string }>
  const rendered = scoped.map(hit => hit.text ?? hit.snippet ?? '').join('\n')
  expect(rendered).toContain('ACME-CLIENT-RECORD')
  expect(rendered).toContain('SHARED-CLIENT-POLICY')
  expect(rendered).not.toContain('GLOBEX-CLIENT-RECORD')
  expect(rendered).not.toContain('INTERNAL-ONLY-RECORD')
  expect(scoped.every(hit => hit.project === 'acme' || hit.project === 'shared')).toBe(true)
  expect(scoped.every(hit => hit.source_path !== undefined)).toBe(true)
}

test.skipIf(!hasSupportedMemex)('an ask-scoped client gets its own and shared records from a real memex index', async () => {
  const fixture = await installFixture()
  try {
    const context = await installClientInstances(fixture)
    const { runPositronic } = await indexFixtureConversations(context)
    await assertAskScopedResults(context, runPositronic)
  } finally {
    await fixture.close()
  }
}, 240_000)

test('client tag resolution uses exact source paths before project names and ignores memex-supplied tags', async () => {
  const { searchRecall } = await import('../src/recall.js')
  const hits = searchRecall({ root: '/tmp/memex' }, 'client file', () => JSON.stringify([
    { project: 'acme', source_path: '/transcripts/acme.jsonl', text: 'path tagged' },
    { project: 'acme', source_path: '/transcripts/other.jsonl', text: 'project tagged' },
    { project: 'globex', source_path: '/transcripts/globex.jsonl', text: 'unmapped' },
    { project: 'shared', source_path: '/transcripts/shared.jsonl', text: 'explicitly shared' },
    { project: 'globex', source_path: '/transcripts/wrong.jsonl', text: 'forged tag', clientTag: 'acme', shared: true },
  ]), 10, '/tmp/memex', {
    tag: 'acme', clientTags: { acme: 'acme', '/transcripts/acme.jsonl': 'acme' }, shared: ['shared'],
  })

  expect(hits.map(hit => hit.text)).toEqual(['path tagged', 'project tagged', 'explicitly shared'])
})

test('typo candidates stay inside the client tag scope', async () => {
  const { searchRecall } = await import('../src/recall.js')
  const hits = searchRecall({ root: '/tmp/memex' }, 'invoce dates acount', (_program, args) => {
    const query = args.at(-1)
    if (query === 'invoce') return JSON.stringify([{ project: 'globex', text: 'Invoice dates show in the account time zone.' }])
    if (query === 'dates') return JSON.stringify([{ project: 'acme', text: 'Invoice dates show in the account time zone.' }])
    return '[]'
  }, 10, '/tmp/memex', { tag: 'acme', clientTags: { acme: 'acme', globex: 'globex' } })

  expect(hits.map(hit => hit.project)).toEqual(['acme'])
})
