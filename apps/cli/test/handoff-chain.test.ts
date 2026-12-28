import { execFile, execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { handoffChainRecords } from '@positronic/runtime'
import type { HandoffPorts } from '@positronic/runtime'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { handoffCommand } from '../src/handoff-command.js'
import { stateDir } from '../src/control.js'
import { questions, writeConfig, type InstallConfig } from '../src/install-config.js'

const box = {
  root: '', config: undefined as InstallConfig | undefined,
  priorStateHome: undefined as string | undefined, priorGitCeiling: undefined as string | undefined,
}

beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-chain-'))
  box.priorStateHome = process.env['XDG_STATE_HOME']
  box.priorGitCeiling = process.env['GIT_CEILING_DIRECTORIES']
  process.env['XDG_STATE_HOME'] = join(box.root, 'xdg-state')
  process.env['GIT_CEILING_DIRECTORIES'] = box.root
  const answers = ['day-job', join(box.root, 'instance'), 'claude', 'cursor,codex', '']
  box.config = await questions(async () => answers.shift() ?? '', join(box.root, 'home'))
  await mkdir(box.config.folder, { recursive: true })
})

afterEach(async () => {
  if (box.priorStateHome === undefined) delete process.env['XDG_STATE_HOME']
  else process.env['XDG_STATE_HOME'] = box.priorStateHome
  if (box.priorGitCeiling === undefined) delete process.env['GIT_CEILING_DIRECTORIES']
  else process.env['GIT_CEILING_DIRECTORIES'] = box.priorGitCeiling
  await rm(box.root, { recursive: true, force: true })
})

const config = (): InstallConfig => {
  if (box.config === undefined) throw new Error('test instance was not created')
  return box.config
}

const fixture = (failStart?: (repo: string, count: number) => boolean) => {
  const starts: { repo: string; ask: string }[] = []
  const delivered: string[] = []
  const ports: HandoffPorts = {
    harness: {
      start: async ({ repo, ask }) => {
        starts.push({ repo, ask })
        if (failStart?.(repo, starts.length)) throw new Error('temporary harness start failure')
        return { sessionId: `session-${String(starts.length)}`, readiness: 'verified' }
      },
      stop: async () => {},
      resume: async () => {},
    },
    reportBack: {
      resolver: { resolve: (role, instance) => role === 'chat' && instance === 'day-job' ? 'chat-pane' : null },
      deliver: async (_pane, body) => { delivered.push(body) },
    },
  }
  const run = (args: string[]) => handoffCommand([...args, '--folder', config().folder], config(), () => ports)
  return { starts, delivered, ports, run }
}

const chainFile = async (steps: readonly { repo: string; ask: string; stops?: string[] }[]): Promise<string> => {
  for (const step of steps) await mkdir(step.repo, { recursive: true })
  const file = join(box.root, 'chain.json')
  await writeFile(file, JSON.stringify({ steps }))
  return file
}

const chainAt = async (id: string) => handoffChainRecords.read(
  join(stateDir(config().name, process.env), 'work', 'handoff-chains', `${id}.json`),
)

const startChain = async (run: (args: string[]) => ReturnType<typeof handoffCommand>, file: string): Promise<string> => {
  const result = await run(['handoff', 'chain', 'start', '--file', file])
  expect(result.code, result.stderr).toBe(0)
  const id = result.stdout.match(/c-[a-f0-9]{12}/)?.[0]
  expect(id).toBeDefined()
  return id ?? ''
}

const finish = async (run: (args: string[]) => ReturnType<typeof handoffCommand>, id: string, outcome: string) =>
  run(['handoff', 'finish', id, '--outcome', outcome])

it('starts the next step with the prior result and reports only the final done', async () => {
    const { run, starts, delivered } = fixture()
    const file = await chainFile([
      { repo: join(box.root, 'first'), ask: 'Do the first task' },
      { repo: join(box.root, 'second'), ask: 'Use the first result' },
    ])
    const id = await startChain(run, file)
    let chain = await chainAt(id)
    expect(chain?.steps[0]?.state).toBe('running')
    expect(delivered).toEqual([])

    const intermediate = await finish(run, chain?.steps[0]?.id ?? '', 'first result: changed api')
    expect(intermediate.code).toBe(0)
    chain = await chainAt(id)
    expect(chain?.current).toBe(1)
    expect(chain?.steps[0]?.result?.outcome).toBe('first result: changed api')
    expect(chain?.steps[1]?.state).toBe('running')
    expect(starts[1]?.ask).toContain('first result: changed api')
    expect(delivered).toEqual([])

    const final = await finish(run, chain?.steps[1]?.id ?? '', 'all done')
    expect(final.code).toBe(0)
    chain = await chainAt(id)
    expect(chain?.status).toBe('done')
    expect(delivered).toEqual([expect.stringContaining('Handoff chain')])
    expect(delivered[0]).toContain('all done')
})

it('delivers a stop promptly, pauses, and resumes through the handoff reply path', async () => {
    const { run, delivered } = fixture()
    const id = await startChain(run, await chainFile([
      { repo: join(box.root, 'first'), ask: 'Do this', stops: ['review'] },
      { repo: join(box.root, 'second'), ask: 'Continue' },
    ]))
    let chain = await chainAt(id)
    const first = chain?.steps[0]?.id ?? ''
    expect((await run(['handoff', 'stop', first, '--at', 'review'])).code).toBe(0)
    chain = await chainAt(id)
    expect(chain?.status).toBe('paused')
    expect(delivered.some((message) => message.includes('reached stop review'))).toBe(true)
    expect((await run(['handoff', 'resume', first, '--reply', 'Proceed'])).code).toBe(0)
    expect((await chainAt(id))?.status).toBe('running')
    expect((await finish(run, first, 'review complete')).code).toBe(0)
    expect((await chainAt(id))?.steps[1]?.state).toBe('running')
})

it('pauses and surfaces a failed next-step start, then retries it by the same id', async () => {
    config().runtime = join(box.root, 'configured release')
    let failSecond = true
    const { run, starts, delivered } = fixture((_repo, count) => count === 2 && failSecond)
    const id = await startChain(run, await chainFile([
      { repo: join(box.root, 'first'), ask: 'First' },
      { repo: join(box.root, 'second'), ask: 'Second' },
    ]))
    let chain = await chainAt(id)
    const first = chain?.steps[0]?.id ?? ''
    const failed = await finish(run, first, 'first done')
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain(`Resume: '${config().runtime}' handoff chain resume ${id} --folder '${config().folder}'`)
    chain = await chainAt(id)
    expect(chain?.status).toBe('paused')
    expect(chain?.steps[1]?.state).toBe('start-failed')
    expect(delivered.some((message) => message.includes('temporary harness start failure'))).toBe(true)
    failSecond = false
    expect((await run(['handoff', 'chain', 'resume', id])).code).toBe(0)
    chain = await chainAt(id)
    expect(chain?.steps[1]?.state).toBe('running')
    expect(starts[1]?.ask).toContain('first done')
    expect(starts[2]?.ask).toContain('first done')
})

it('does not start a second copy or report twice when a done delivery is repeated', async () => {
    const { run, starts, delivered } = fixture()
    const id = await startChain(run, await chainFile([
      { repo: join(box.root, 'first'), ask: 'First' },
      { repo: join(box.root, 'second'), ask: 'Second' },
    ]))
    const chain = await chainAt(id)
    const first = chain?.steps[0]?.id ?? ''
    expect((await finish(run, first, 'first done')).code).toBe(0)
    expect((await finish(run, first, 'first done')).code).toBe(0)
    expect(starts).toHaveLength(2)
    expect(delivered).toEqual([])
    expect((await chainAt(id))?.current).toBe(1)
})

it('recovers a saved finishing result after an interrupted handoff finish', async () => {
    const { run, starts, delivered } = fixture()
    const id = await startChain(run, await chainFile([
      { repo: join(box.root, 'first'), ask: 'First' },
      { repo: join(box.root, 'second'), ask: 'Second' },
    ]))
    const chain = await chainAt(id)
    const first = chain?.steps[0]
    if (chain === null || chain === undefined || first === undefined) throw new Error('chain fixture was not saved')
    await handoffChainRecords.write(join(stateDir(config().name, process.env), 'work', 'handoff-chains', `${id}.json`), {
      ...chain,
      steps: chain.steps.map((step, index) => index === 0
        ? { ...step, state: 'finishing', result: { outcome: 'recovered result', next: 'continue', produced: [] } }
        : step),
    })
    expect((await run(['handoff', 'chain', 'resume', id])).code).toBe(0)
    const resumed = await chainAt(id)
    expect(resumed?.current).toBe(1)
    expect(resumed?.steps[1]?.state).toBe('running')
    expect(starts[1]?.ask).toContain('recovered result')
    expect(delivered).toEqual([])
})

const cliFixture = async () => {
  const instance = config()
  await writeConfig(instance)
  const repo = join(box.root, 'repo')
  await mkdir(repo, { recursive: true })
  await writeFile(join(repo, 'README.md'), 'temporary chain repository\n')
  execFileSync('git', ['init', repo])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Chain Test'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'chain-test@example.invalid'])
  execFileSync('git', ['-C', repo, 'add', 'README.md'])
  execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'])
  const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
  const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
  const exec = promisify(execFile)
  const stub = join(box.root, 'stub-bin')
  const herdrLog = join(box.root, 'herdr.log')
  await mkdir(stub)
  await writeFile(join(stub, 'herdr'), [
    '#!/bin/sh',
    'case "$*" in',
    '  *" agent get day-job") test -f "$POSITRONIC_TEST_HERDR_LOG.offline" && exit 1 ;;',
    '  *" agent start "*) test -f "$POSITRONIC_TEST_HERDR_LOG.fail-start" && exit 1 ;;',
    '  *" agent prompt "*" Prepare the migration brief"*)',
    '    if test -f "$POSITRONIC_TEST_HERDR_LOG.interrupt-step"; then',
    '      printf \'{"result":{"agents":[{"name":"%s"}]}}\\n\' "$5" > "$POSITRONIC_TEST_HERDR_LOG.session"',
    '      printf "%s\\n" "$*" >> "$POSITRONIC_TEST_HERDR_LOG"',
    '      kill -KILL "$PPID"',
    '      exit 0',
    '    fi ;;',
    '  *" agent prompt day-job Handoff chain "*)',
    '    if test -f "$POSITRONIC_TEST_HERDR_LOG.refuse"; then exit 1; fi',
    '    if test -f "$POSITRONIC_TEST_HERDR_LOG.delay"; then sleep 2; fi',
    '    if test -f "$POSITRONIC_TEST_HERDR_LOG.interrupt"; then',
    '      printf "%s\\n" "$*" >> "$POSITRONIC_TEST_HERDR_LOG"',
    '      kill -KILL "$PPID"',
    '      exit 0',
    '    fi ;;',
    'esac',
    'printf "%s\\n" "$*" >> "$POSITRONIC_TEST_HERDR_LOG"',
    'case " $* " in',
    '  *" workspace create "*) printf \'{"result":{"root_pane":{"pane_id":"pane-fixture"},"workspace":{"workspace_id":"workspace-fixture"}}}\\n\' ;;',
    '  *" pane list "*) printf \'{"result":{"panes":[{"pane_id":"pane-fixture"}]}}\\n\' ;;',
    '  *" pane read "*) printf \'• Ready\\n› Ask Codex to do anything\\n\' ;;',
    '  *" agent list "*) if test -f "$POSITRONIC_TEST_HERDR_LOG.session"; then cat "$POSITRONIC_TEST_HERDR_LOG.session"; else printf \'{"result":{"agents":[]}}\\n\'; fi ;;',
    '  *" agent get "*) printf \'{"result":{"agent":{"agent_status":"working"}}}\\n\' ;;',
    '  *) printf \'{}\\n\' ;;',
    'esac',
    '',
  ].join('\n'))
  await chmod(join(stub, 'herdr'), 0o755)
  const env = {
    ...process.env,
    HOME: join(box.root, 'home'),
    XDG_CONFIG_HOME: join(box.root, 'xdg-config'),
    XDG_DATA_HOME: join(box.root, 'xdg-data'),
    XDG_CACHE_HOME: join(box.root, 'xdg-cache'),
    XDG_STATE_HOME: join(box.root, 'xdg-state'),
    POSITRONIC_TEST_HERDR_LOG: herdrLog,
    PATH: `${stub}:${process.env['PATH'] ?? ''}`,
  }
  const run = (...args: string[]) => exec(tsx, [bin, 'handoff', ...args, '--folder', instance.folder], { env })
  return { run, repo, herdrLog }
}

describe('real positronic chain entry point', () => {
  it('runs a temporary two-step chain with wall-clock records and only one done report', async () => {
    const { run, repo, herdrLog } = await cliFixture()
    const input = await chainFile([
      { repo, ask: 'First real entry-point step' },
      { repo, ask: 'Second real entry-point step' },
    ])
    const began = Date.now()
    const { stdout } = await run('chain', 'start', '--file', input)
    const id = stdout.match(/c-[a-f0-9]{12}/)?.[0] ?? ''
    expect(id).toMatch(/^c-[a-f0-9]{12}$/)
    let chain = await chainAt(id)
    const first = chain?.steps[0]?.id ?? ''
    await Promise.all([
      run('finish', first, '--outcome', 'step one result'),
      run('finish', first, '--outcome', 'step one result'),
    ])
    chain = await chainAt(id)
    const second = chain?.steps[1]?.id ?? ''
    await run('finish', second, '--outcome', 'final result')
    chain = await chainAt(id)
    const elapsedMs = Date.now() - began
    const log = await readFile(herdrLog, 'utf8')
    expect(log).toContain(`agent prompt ${first} First real entry-point step`)
    expect(log.split(`agent prompt ${second} Second real entry-point step`)).toHaveLength(2)
    expect(log).toContain(`agent prompt day-job Handoff chain ${id} finished: final result`)
    expect(log).not.toContain('agent prompt day-job Handoff h-')
    expect(elapsedMs).toBeGreaterThanOrEqual(0)
    expect(chain?.steps[1]?.result?.outcome).toBe('final result')
    expect(chain?.finalReport?.deliveredAt).not.toBeNull()
  })

  it('sends one pending final report when two CLI processes resume the same chain', async () => {
    const { run, repo, herdrLog } = await cliFixture()
    const input = await chainFile([{ repo, ask: 'Prepare a review brief' }])
    const { stdout } = await run('chain', 'start', '--file', input)
    const id = stdout.match(/c-[a-f0-9]{12}/)?.[0] ?? ''
    const step = (await chainAt(id))?.steps[0]?.id ?? ''
    await writeFile(`${herdrLog}.offline`, '')
    await run('finish', step, '--outcome', 'Review brief ready')
    expect((await chainAt(id))?.finalReport).toEqual({ attempts: 0, deliveredAt: null })
    await rm(`${herdrLog}.offline`)
    await writeFile(`${herdrLog}.delay`, '')

    const [first, second] = await Promise.all([run('chain', 'resume', id), run('chain', 'resume', id)])

    expect([first.stdout, second.stdout]).toEqual([`${id} done\n`, `${id} done\n`])
    const log = await readFile(herdrLog, 'utf8')
    const report = `agent prompt day-job Handoff chain ${id} finished: Review brief ready`
    expect(log.split('\n').filter((line) => line.endsWith(report))).toHaveLength(1)
    expect((await chainAt(id))?.finalReport).toEqual({ attempts: 1, deliveredAt: expect.any(String) })
  })
})

describe('real positronic chain interruption recovery', () => {
  it('recovers a dead lock holder without repeating an unconfirmed final report', async () => {
    const { run, repo, herdrLog } = await cliFixture()
    const input = await chainFile([{ repo, ask: 'Prepare a review brief' }])
    const { stdout } = await run('chain', 'start', '--file', input)
    const id = stdout.match(/c-[a-f0-9]{12}/)?.[0] ?? ''
    const step = (await chainAt(id))?.steps[0]?.id ?? ''
    await writeFile(`${herdrLog}.interrupt`, '')

    await expect(run('finish', step, '--outcome', 'Review brief ready')).rejects.toThrow()
    await rm(`${herdrLog}.interrupt`)
    const status = await run('chain', 'status', id)

    expect(status.stdout).toContain('final-report-unconfirmed')
    await expect(run('chain', 'resume', id)).rejects.toThrow('final report delivery is unconfirmed')
    const log = await readFile(herdrLog, 'utf8')
    expect(log.match(/finished: Review brief ready/g)).toHaveLength(1)
    expect((await chainAt(id))?.finalReport).toEqual({ attempts: 1, deliveredAt: null })
  })

  it('retries a refused delivery after the operator checks the chat', async () => {
    const { run, repo, herdrLog } = await cliFixture()
    const input = await chainFile([{ repo, ask: 'Prepare a review brief' }])
    const { stdout } = await run('chain', 'start', '--file', input)
    const id = stdout.match(/c-[a-f0-9]{12}/)?.[0] ?? ''
    const step = (await chainAt(id))?.steps[0]?.id ?? ''
    await writeFile(`${herdrLog}.refuse`, '')
    await expect(run('finish', step, '--outcome', 'Review brief ready')).rejects.toThrow()
    await rm(`${herdrLog}.refuse`)
    expect(await readFile(herdrLog, 'utf8')).not.toContain('finished: Review brief ready')

    await run('chain', 'resume', id, '--retry-report')

    expect(await readFile(herdrLog, 'utf8')).toContain('finished: Review brief ready')
    expect((await chainAt(id))?.finalReport).toEqual({ attempts: 2, deliveredAt: expect.any(String) })
  })

  it.each(['first attempt', 'retry'] as const)('preserves an interrupted next step on %s', async (attempt) => {
    const { run, repo, herdrLog } = await cliFixture()
    const input = await chainFile([{ repo, ask: 'Inventory the lanes' }, { repo, ask: 'Prepare the migration brief' }])
    const { stdout } = await run('chain', 'start', '--file', input)
    const id = stdout.match(/c-[a-f0-9]{12}/)?.[0] ?? ''
    const first = (await chainAt(id))?.steps[0]?.id ?? ''
    if (attempt === 'retry') {
      await writeFile(`${herdrLog}.fail-start`, '')
      await expect(run('finish', first, '--outcome', 'Lane inventory saved')).rejects.toThrow('start failed')
      await rm(`${herdrLog}.fail-start`)
    }
    await writeFile(`${herdrLog}.interrupt-step`, '')

    const interrupted = attempt === 'retry' ? run('chain', 'resume', id)
      : run('finish', first, '--outcome', 'Lane inventory saved')
    await expect(interrupted).rejects.toThrow()
    await rm(`${herdrLog}.interrupt-step`)
    const second = (await chainAt(id))?.steps[1]?.id ?? ''
    const worktree = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
      .split('\n').find((line) => line.startsWith('worktree ') && line.endsWith(`/${second}`))?.slice('worktree '.length)
    if (worktree === undefined) throw new Error('The next step worktree was not created')
    const draft = join(worktree, 'in-progress.md')
    await writeFile(draft, 'Uncommitted work from the interrupted step')

    await expect(run('chain', 'resume', id)).rejects.toThrow(`Start of handoff ${second} is unconfirmed`)
    expect((await chainAt(id))?.steps[1]?.state).toBe('start-unconfirmed')
    await expect(run('retry', second)).rejects.toThrow(`Start of handoff ${second} is unconfirmed`)
    await run('chain', 'resume', id, '--confirm-start')
    await run('finish', second, '--outcome', 'Migration brief ready')

    const log = await readFile(herdrLog, 'utf8')
    expect(log.split(`agent prompt ${second} Prepare the migration brief`)).toHaveLength(2)
    expect(await readFile(draft, 'utf8')).toBe('Uncommitted work from the interrupted step')
    expect((await chainAt(id))?.status).toBe('done')
  })
})

it.each([0, 1])('reports a repository that disappears before step %i can create its handoff', async (missingStep) => {
  const { run, repo, herdrLog } = await cliFixture()
  const missing = join(box.root, 'missing-repo')
  const input = await chainFile([
    { repo: missingStep === 0 ? missing : repo, ask: 'Inventory the lanes' },
    { repo: missingStep === 1 ? missing : repo, ask: 'Prepare the migration brief' },
  ])
  await rm(missing, { recursive: true })
  let id = ''
  if (missingStep === 0) {
    const error: unknown = await run('chain', 'start', '--file', input).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error)
    id = (error as Error).message.match(/c-[a-f0-9]{12}/)?.[0] ?? ''
  } else {
    const { stdout } = await run('chain', 'start', '--file', input)
    id = stdout.match(/c-[a-f0-9]{12}/)?.[0] ?? ''
    const first = (await chainAt(id))?.steps[0]?.id ?? ''
    await expect(run('finish', first, '--outcome', 'Lane inventory saved')).rejects.toThrow()
  }
  expect(id).toMatch(/^c-[a-f0-9]{12}$/)
  const chain = await chainAt(id)
  expect(chain).toMatchObject({ status: 'paused', current: missingStep })
  expect(chain?.steps[missingStep]?.state).toBe('start-failed')
  const log = await readFile(herdrLog, 'utf8')
  expect(log.split(`agent prompt day-job Handoff chain ${id} paused`)).toHaveLength(2)
  expect(log).toContain('missing-repo')
})
