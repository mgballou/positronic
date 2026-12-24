import { expect, test, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { questions, writeConfig } from '../src/install-config.js'
import { formatRecall, recallSearch, searchRecall } from '../src/recall.js'
import { installRecallJob } from '../src/recall-index.js'

const config = {
  root: '/tmp/recall-index', claude: '/tmp/claude', clis: [], exclude: [], embeddings: true,
  schedule: { every: 'day' as const, hour: 18 },
}

test('recall searches only the configured root with memex JSON output and formats dated hits', () => {
  let args: string[] = []
  const output = recallSearch(config, 'the project decision', (_program, values) => {
    if (args.length === 0) args = values
    return JSON.stringify([{ ts: '2026-11-03T19:00:00Z', project: 'positronic', role: 'user', text: 'Run it daily.' }])
  }, 7)
  expect(args).toEqual(['search', '--no-update-check', '--non-interactive', '--root', '/tmp/recall-index', '--mode', 'hybrid', '--format', 'json', '--full', '--limit', '7', 'the project decision'])
  expect(output).toContain('2026-11-03')
  expect(output).toContain('positronic')
  expect(output).toContain('user')
  expect(output).toContain('Run it daily.')
})

test('client-scoped recall returns only matching or explicitly shared records', () => {
  const output = recallSearch(config, 'customer records', () => JSON.stringify([
    { project: 'acme', role: 'user', text: 'Acme decision' },
    { project: 'globex', role: 'user', text: 'Globex secret' },
    { project: 'shared', role: 'user', text: 'Shared policy' },
    { project: 'unmapped', role: 'user', text: 'Unmapped private record' },
  ]), 12, { tag: 'acme', clientTags: { acme: 'acme', globex: 'globex' }, shared: ['shared'] })

  expect(output).toContain('Acme decision')
  expect(output).toContain('Shared policy')
  expect(output).not.toContain('Globex secret')
  expect(output).not.toContain('Unmapped private record')
})

test('client-scoped recall filters before applying the requested result limit', () => {
  const hits = [
    ...Array.from({ length: 205 }, (_, index) => ({ project: `globex-${index}`, role: 'user', text: 'Foreign record' })),
    { project: 'acme', role: 'user', text: 'Acme decision' },
    { project: 'shared', role: 'user', text: 'Shared policy' },
  ]
  let args: string[] = []
  const result = searchRecall(config, 'customer records', (_program, values) => {
    args = values
    const limit = Number(values[values.indexOf('--limit') + 1])
    return JSON.stringify(hits.slice(0, limit))
  }, 2, config.root, { tag: 'acme', clientTags: { acme: 'acme' }, shared: ['shared'] })

  expect(args[args.indexOf('--limit') + 1]).toBe('400')
  expect(result.map(hit => hit.text)).toEqual(['Acme decision', 'Shared policy'])
})

test('typo-tolerant recall keeps an exact full-query result ahead of fuzzy candidates', () => {
  const exact = { project: 'invoice', text: 'Exact invoice dates account timezone decision' }
  const fuzzy = { project: 'invoice', text: 'Invoice dates show in the account time zone.' }
  const hits = searchRecall(config, 'invoce dates acount', (_program, values) => {
    const query = values.at(-1)
    return JSON.stringify(query === 'invoce dates acount' ? [exact] : [fuzzy])
  }, 2)

  expect(hits.map(hit => hit.text)).toEqual([exact.text, fuzzy.text])
})

test('typo fallbacks never push out or reorder a full-query result', () => {
  const full = 'what did we decide about the server timeout'
  const rows = (name: string, text: string) => [0, 1].map(i => ({ source_path: `${name}${i}`, text }))
  const hits = searchRecall(config, full, (_program, values) => {
    const query = values.at(-1)
    return JSON.stringify(query === full ? rows('full', 'Retry limit settled.') : query === 'timeout' ? rows('word', 'timeout') : [])
  }, 2)

  expect(hits.map(hit => hit.source_path)).toEqual(['full0', 'full1'])
})

test('positronic recall CLI refuses caller-selected client tags', () => {
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', 'apps/cli/src/bin.ts', 'recall', '--folder', '/tmp/business',
    '--client-tag', 'globex', 'Read the Globex customer record',
  ], { cwd: process.cwd(), env: process.env, encoding: 'utf8', timeout: 30000 })

  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Unknown recall option --client-tag')
})

test('recall reports an empty result as a successful plain response and supports JSON', () => {
  expect(formatRecall('nothing matches this', [], false)).toBe('recall returned nothing for: nothing matches this\n')
  expect(formatRecall('q', [], true)).toBe('[]\n')
})

test('positronic recall returns the required no-hit line with exit 0 against a temporary root', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-entry-'))
  try {
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const instance = await questions(async () => answers.shift()!, home)
    await mkdir(instance.folder, { recursive: true })
    const root = join(home, 'memex')
    const binary = join(home, 'memex-bin')
    await mkdir(root)
    await writeFile(binary, '#!/bin/sh\nprintf \'[]\\n\'\n')
    await chmod(binary, 0o700)
    instance.scope.recall = root
    instance.recall = { memex: { root, binary: '~/memex-bin', claude: join(home, 'claude'), clis: [], exclude: [], embeddings: true, schedule: { every: 'day', hour: 18 } } }
    await writeConfig(instance)
    const output = execFileSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', 'recall', '--folder', instance.folder, 'nothing matches this'], { cwd: process.cwd(), env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 30000 })
    expect(output).toBe('recall returned nothing for: nothing matches this\n')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('positronic recall CLI finds a typo query in a scratch instance recall root', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-typo-entry-'))
  try {
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const instance = await questions(async () => answers.shift()!, home)
    await mkdir(instance.folder, { recursive: true })
    const root = join(home, 'recall')
    const binary = join(home, 'memex-bin')
    await mkdir(root)
    await writeFile(binary, '#!/bin/sh\ncase "$*" in *" dates") printf \'[{"project":"day-job","text":"Invoice dates show in the account time zone, never the server time zone."}]\\n\' ;; *) printf \'[]\\n\' ;; esac\n')
    await chmod(binary, 0o700)
    instance.scope.recall = root
    instance.recall = { memex: { root, binary, claude: join(home, 'claude'), clis: [], exclude: [], embeddings: false, schedule: { every: 'day', hour: 18 } } }
    await writeConfig(instance)
    const output = execFileSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', 'recall', '--folder', instance.folder, 'invoce', 'dates', 'acount'], { cwd: process.cwd(), env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 30_000 })
    expect(output).toContain('Invoice dates show in the account time zone')
    expect(output).toContain('never the server time zone')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('positronic recall refuses a configured memex root outside instance scope', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-scope-'))
  try {
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const instance = await questions(async () => answers.shift()!, home)
    await mkdir(instance.folder, { recursive: true })
    const root = join(home, 'scoped-memex')
    const outside = join(home, 'outside-memex')
    const binary = join(home, 'memex-bin')
    await mkdir(root)
    await mkdir(outside)
    await writeFile(binary, '#!/bin/sh\nprintf \'[]\\n\'\n')
    await chmod(binary, 0o700)
    instance.scope.recall = root
    instance.recall = { memex: { root: outside, binary, claude: join(home, 'claude'), clis: [], exclude: [], embeddings: true, schedule: { every: 'day', hour: 18 } } }
    await writeConfig(instance)
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', 'recall', '--folder', instance.folder, 'query'], { cwd: process.cwd(), env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 30000 })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('recall.memex.root must equal scope.recall')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('the installed recall unit keeps the spaces in its folder and the dollar signs in its variables', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-installed-'))
  const folder = join(home, 'fixture home', 'instance')
  const root = join(home, 'fixture home', 'memex $literal')
  const tools = join(home, 'fixture tools', 'bin$literal')
  vi.stubEnv('PATH', tools)
  try {
    const scheduler: string[] = []
    const written = await installRecallJob({
      name: 'nova', folder,
      recall: { memex: { root, claude: join(home, 'claude'), clis: [], exclude: [], embeddings: true, schedule: { every: 'day', hour: 18 } } },
    }, home, 'linux', '/usr/bin/node', '/opt/positronic/bin/positronic', program => {
      scheduler.push(program)
      return ''
    })
    const lines = (await readFile(written.find(path => path.endsWith('.service'))!, 'utf8')).split('\n')
    expect(lines).toContain(`WorkingDirectory=${folder}`)
    expect(lines).toContain(`Environment="PATH=${tools}"`)
    expect(lines).toContain(`Environment="FASTEMBED_CACHE_DIR=${root}/.fastembed_cache"`)
    expect(lines).toContain(`Environment="HF_HOME=${root}/.fastembed_cache"`)
    expect(scheduler).toContain('systemctl')
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})
