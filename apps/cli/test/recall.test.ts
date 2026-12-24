import { expect, test, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { command } from '../src/command.js'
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

test('recall adds a one-edit match with one lexical fallback and excludes unrelated candidates', () => {
  const exact = { project: 'invoice', text: 'Invoce dates acount shorthand as originally recorded' }
  const match = { project: 'invoice', text: 'Invoice issued.' }
  const unrelated = Array.from({ length: 10 }, (_, index) => ({ project: 'invoice', text: `Billing contacts ${index}.` }))
  const run = vi.fn((_program: string, args: string[]) => {
    const query = args.at(-1)
    if (query === 'invoce dates acount') return JSON.stringify([exact])
    const limit = Number(args[args.indexOf('--limit') + 1])
    return JSON.stringify(query?.split(' ').includes('invoice') ? [...unrelated, match, match].slice(0, limit) : [])
  })
  const hits = searchRecall(config, 'invoce dates acount', run, 3)
  expect(hits).toEqual([exact, match])
  expect(run).toHaveBeenCalledTimes(2)
  const fallback = run.mock.calls[1]![1]
  expect(fallback[fallback.indexOf('--mode') + 1]).toBe('lexical')
})

test('typo recall keeps primary hits in order around a stronger spelling match', () => {
  const exact = { text: 'Invoce dates acount original' }
  const weakFirst = { text: 'dates for operations' }
  const weakSecond = { text: 'dates for billing' }
  const match = { text: 'Invoice dates show in the account time zone.' }
  const full = 'invoce dates acount'
  const hits = searchRecall(config, full, (_program, args) => {
    const query = args.at(-1)
    if (query === full) return JSON.stringify([exact, weakFirst, weakSecond, { text: 'dates for a workshop' }])
    return JSON.stringify(query?.split(' ').includes('invoice') ? [weakSecond, match] : [])
  }, 4)

  expect(hits).toEqual([exact, match, weakFirst, weakSecond])
})

test.each([
  { path: 'unscoped', repetitions: 200_000 },
  { path: 'scoped', repetitions: 200_000 },
  { path: 'scoped widening', repetitions: 200_000 },
  { path: 'fallback-specific byte limit', repetitions: 80_000 },
] as const)(
  'recall preserves exact results when recovery exceeds its byte budget ($path)',
  ({ path, repetitions }) => {
    const exact = { project: 'fixture', text: 'Invoice approved.' }
    const search = vi.fn<typeof command>((_program, args, _cwd, _env, maxBuffer) => {
      if (args.at(-1) === 'invoice') return JSON.stringify([exact])
      if (path === 'scoped widening' && args.includes('100')) {
        return JSON.stringify(Array.from({ length: 100 }, () => ({ project: 'foreign', text: 'Invoices' })))
      }
      return command(process.execPath, [
        '-e', "process.stdout.write(JSON.stringify([{text: 'Invoices ' + 'details '.repeat(Number(process.argv[1]))}]))",
        String(repetitions),
      ], undefined, undefined, maxBuffer)
    })
    const scope = path === 'unscoped' || path === 'fallback-specific byte limit' ? undefined : { tag: 'fixture', clientTags: { fixture: 'fixture' } }

    const hits = searchRecall(config, 'invoice', search, 2, config.root, scope)
    expect(hits).toHaveLength(1)
    expect(hits[0]).toEqual(exact)
    expect(search).toHaveBeenCalledTimes(path === 'scoped widening' ? 3 : 2)
  },
)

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
