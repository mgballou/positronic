import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import type { HandoffPorts } from '@positronic/runtime'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { handoffCommand } from '../apps/cli/src/handoff-command.js'
import { questions, writeConfig, type InstallConfig } from '../apps/cli/src/install-config.js'
import { CURSOR_FIXTURES } from '../packages/deciding/src/adapter-kit/fixtures/cursor.js'

const exec = promisify(execFile)
const ticket = fileURLToPath(new URL('./fixtures/paste-to-pr/ticket.md', import.meta.url))
const cursorScreen = fileURLToPath(new URL('../packages/deciding/test/fixtures/cursor-start.txt', import.meta.url))
const bin = fileURLToPath(new URL('../apps/cli/src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url))
const adapterNext = 'Implement the production Cursor session lifecycle adapter and readiness path, then rerun this journey with an authenticated isolated Cursor session and create a hosted PR'

const box = {
  root: '',
  config: undefined as InstallConfig | undefined,
  priorStateHome: undefined as string | undefined,
}

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const command = args[0] === 'commit' ? [args[0], '--no-gpg-sign', ...args.slice(1)] : args
  const { stdout } = await exec('git', command, { cwd, timeout: 15_000 })
  return stdout.trim()
}

beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-paste-to-pr-'))
  box.priorStateHome = process.env['XDG_STATE_HOME']
  process.env['XDG_STATE_HOME'] = join(box.root, 'state')
  const answers = ['paste-proof', join(box.root, 'instance'), 'claude', 'cursor', '']
  box.config = await questions(async () => answers.shift() ?? '', join(box.root, 'home'))
  box.config.runtime = join(box.root, 'configured release')
  await mkdir(box.config.folder, { recursive: true })
  await writeConfig(box.config)
})

afterEach(async () => {
  if (box.priorStateHome === undefined) delete process.env['XDG_STATE_HOME']
  else process.env['XDG_STATE_HOME'] = box.priorStateHome
  await rm(box.root, { recursive: true, force: true })
})

const config = (): InstallConfig => {
  if (box.config === undefined) throw new Error('no instance config')
  return box.config
}

const createProject = async (): Promise<{ project: string; remote: string }> => {
  const project = join(box.root, 'project')
  const remote = join(box.root, 'project.git')
  await mkdir(project)
  await git(box.root, 'init', '--bare', remote)
  await git(project, 'init', '--initial-branch=main')
  await git(project, 'config', 'user.name', 'Paste Acceptance')
  await git(project, 'config', 'user.email', 'paste-acceptance@example.invalid')
  await writeFile(join(project, 'README.md'), '# Paste fixture\n')
  await git(project, 'add', 'README.md')
  await git(project, 'commit', '-m', 'seed local paste fixture')
  await git(project, 'remote', 'add', 'origin', remote)
  await git(project, 'push', '-u', 'origin', 'main')
  return { project, remote }
}

const journeyPorts = (project: string, ask: string, calls: string[]): HandoffPorts => ({
  harness: {
    start: async ({ repo, ask: received, stops }) => {
      calls.push(`start ${stops.join(',')}`)
      expect(repo).toBe(project)
      expect(received).toBe(ask)
      await git(project, 'switch', '-c', 'paste-to-pr-proof')
      return 'cursor-session-fixture'
    },
    stop: async (session, at) => { calls.push(`stop ${session} ${at}`) },
    resume: async (session, reply) => {
      calls.push(`resume ${session} ${reply}`)
      if (reply === 'Approved: proceed with the ticket') {
        await writeFile(join(project, 'README.md'), '# Paste fixture\n\nTicket: paste-to-pr-proof\n')
        await git(project, 'add', 'README.md')
        await git(project, 'commit', '-m', 'complete pasted ticket')
      }
      if (reply === 'Approved: push the reviewed change') {
        await git(project, 'push', 'origin', 'HEAD:refs/heads/paste-to-pr-proof')
      }
    },
  },
  reportBack: {
    resolver: { resolve: (role, instance) => role === 'chat' && instance === config().name ? 'test-chat' : null },
    deliver: async (_pane, body) => { calls.push(`report ${body}`) },
  },
})

const runHandoff = (ports: HandoffPorts, args: string[]) =>
  handoffCommand([...args, '--folder', config().folder], config(), () => ports)

describe('the paste-to-PR journey', () => {
  it('runs the pasted ticket through both approvals and pushes a local PR candidate', async () => {
    const ask = await readFile(ticket, 'utf8')
    const { project, remote } = await createProject()
    const calls: string[] = []
    const ports = journeyPorts(project, ask, calls)

    const startedAt = Date.now()
    const started = await runHandoff(ports, [
      'handoff', project, '--ask', ask, '--harness', 'cursor',
      '--stop-after', 'spec', '--stop-after', 'review',
    ])
    expect(started.code).toBe(0)
    const id = started.stdout.split(/\s/)[0] ?? ''
    expect(id).toMatch(/^h-/)

    expect((await runHandoff(ports, ['handoff', 'stop', id, '--at', 'spec'])).stdout).toContain('needs-person at spec')
    expect((await runHandoff(ports, ['handoff', 'resume', id, '--reply', 'Approved: proceed with the ticket'])).stdout)
      .toContain('working')
    expect((await runHandoff(ports, ['handoff', 'stop', id, '--at', 'review'])).stdout).toContain('needs-person at review')
    expect((await runHandoff(ports, ['handoff', 'resume', id, '--reply', 'Approved: push the reviewed change'])).stdout)
      .toContain('working')
    const finished = await runHandoff(ports, [
      'handoff', 'finish', id, '--outcome', 'Pushed paste-to-pr-proof to the local PR remote',
      '--next', adapterNext,
    ])
    expect(finished.code).toBe(0)
    const sentinel = JSON.parse(await readFile(
      join(box.root, 'state', 'positronic', config().name, 'sentinels', `${id}.json`), 'utf8',
    )) as { next: string | null }
    expect(sentinel.next).toBe(adapterNext)

    expect(await git(remote, 'rev-parse', '--verify', 'refs/heads/paste-to-pr-proof')).toMatch(/^[0-9a-f]{40,64}$/)
    await git(project, 'fetch', 'origin', 'paste-to-pr-proof:refs/remotes/origin/paste-to-pr-proof')
    expect(await git(project, 'show', 'origin/paste-to-pr-proof:README.md')).toContain('paste-to-pr-proof')
    expect(calls).toEqual([
      'start spec,review',
      'stop cursor-session-fixture spec',
      expect.stringContaining('reached stop spec'),
      'resume cursor-session-fixture Approved: proceed with the ticket',
      'stop cursor-session-fixture review',
      expect.stringContaining('reached stop review'),
      'resume cursor-session-fixture Approved: push the reviewed change',
      expect.stringContaining('finished: Pushed paste-to-pr-proof'),
    ])

    const handoffsDir = join(box.root, 'state', 'positronic', config().name, 'work', 'handoffs')
    const { stdout: listed } = await exec(tsx, [bin, 'handoffs', '--folder', config().folder], {
      env: { ...process.env, HOME: join(box.root, 'home') },
      timeout: 15_000,
    })
    expect(listed).toContain('No open handoffs.')
    const recordNames = await readdir(handoffsDir)
    const record = JSON.parse(await readFile(join(handoffsDir, recordNames.find((name) => name === `${id}.json`) ?? ''), 'utf8')) as {
      createdAt: string
      startedAt: string | null
      state: string
    }
    const finishedAt = Date.now()
    expect(Date.parse(record.createdAt)).toBeGreaterThanOrEqual(startedAt)
    expect(Date.parse(record.startedAt ?? '')).toBeLessThanOrEqual(finishedAt)
    expect(record.state).toBe('done')

  })
})

describe('the production readiness boundary', () => {
  it('records the known logged-out Cursor screen as blocked and withholds the pasted ticket', async () => {
    const ask = await readFile(ticket, 'utf8')
    const recordedScreen = await readFile(cursorScreen, 'utf8')
    await git(box.root, 'init', '--initial-branch=main')
    await git(box.root, 'config', 'user.name', 'Paste Acceptance')
    await git(box.root, 'config', 'user.email', 'paste-acceptance@example.invalid')
    await writeFile(join(box.root, 'handoff-fixture.md'), 'temporary real Git repository\n')
    await git(box.root, 'add', 'handoff-fixture.md')
    await git(box.root, 'commit', '-m', 'seed blocked handoff repository')
    const stubs = join(box.root, 'bin')
    await mkdir(stubs)
    const log = join(box.root, 'herdr.log')
    await writeFile(join(stubs, 'herdr'), [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$POSITRONIC_TEST_HERDR_LOG"',
      'case " $* " in',
      '  *" workspace create "*) while [ "$1" != "--label" ]; do shift; done; printf "%s" "$2" > "$POSITRONIC_TEST_HERDR_LOG.label"; printf \'{"result":{"root_pane":{"pane_id":"pane-fixture"},"workspace":{"workspace_id":"workspace-fixture"}}}\\n\' ;;',
      '  *" workspace list "*) printf \'{"result":{"workspaces":[{"workspace_id":"workspace-fixture","label":"%s"}]}}\\n\' "$(cat "$POSITRONIC_TEST_HERDR_LOG.label")" ;;',
      '  *" agent list "*) printf \'{"result":{"agents":[]}}\\n\' ;;',
      '  *" agent start "*) printf \'{}\\n\' ;;',
      '  *" pane list "*) printf \'{"result":{"panes":[{"pane_id":"pane-fixture"}]}}\\n\' ;;',
      '  *" pane read "*) cat "$POSITRONIC_TEST_CURSOR_SCREEN" ;;',
      '  *" workspace close "*) printf \'{}\\n\' ;;',
      '  *) printf \'{}\\n\' ;;',
      'esac',
      '',
    ].join('\n'))
    await chmod(join(stubs, 'herdr'), 0o755)
    const blocked = await exec(tsx, [
      bin, 'handoff', box.root, '--ask', ask, '--harness', 'cursor',
      '--stop-after', 'spec', '--stop-after', 'review', '--folder', config().folder,
    ], {
      env: {
        ...process.env,
        HOME: join(box.root, 'home'),
        PATH: `${stubs}:${process.env['PATH'] ?? ''}`,
        POSITRONIC_TEST_HERDR_LOG: log,
        POSITRONIC_TEST_CURSOR_SCREEN: cursorScreen,
      },
      timeout: 15_000,
    }).then(
      () => { throw new Error('blocked Cursor startup unexpectedly exited successfully') },
      (error: unknown) => error as { code?: number | string; stdout?: string; stderr?: string },
    )

    expect(blocked.code).toBe(1)
    expect(blocked.stderr).toContain(`Retry: '${config().runtime}' handoff retry h-`)
    const calls = await readFile(log, 'utf8')
    expect(calls).toContain('workspace close workspace-fixture')
    expect(calls).not.toContain(ask)
    const handoffsDir = join(box.root, 'state', 'positronic', config().name, 'work', 'handoffs')
    const records = await readdir(handoffsDir)
    const record = JSON.parse(await readFile(join(handoffsDir, records[0]!), 'utf8')) as {
      state: string
      handoff: { readiness?: string; failure: { reason: string; attempts: number } | null }
    }
    expect(record).toMatchObject({
      state: 'needs-person',
      handoff: { readiness: 'blocked', failure: {
        reason: expect.stringContaining('sign-in screen'), attempts: 1,
      } },
    })
    expect(CURSOR_FIXTURES[0]?.expected).toMatchObject({
      kind: 'unreadable',
      detail: 'cursor: no recorded screen for this harness reads this yet',
    })
    expect(recordedScreen).toContain('Signing in with the browser')
    expect(recordedScreen).toContain('click this link to log in')
  })
})
