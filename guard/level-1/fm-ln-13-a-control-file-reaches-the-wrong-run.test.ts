/**
 * **FM-LN-13 (inferred level 1): a control file acts on a run it was not
 * written for, or never reaches the run it was.**
 *
 * 23 September, 12:05 AM: a stop written the evening before for an ad hoc run
 * stopped the night run before any of its 12 rows started. The rules: a
 * control file must name its run; a half-written file is never read as
 * a control; a name from the command line never reaches a path outside
 * the control folder. The writer half is `positronic stop`; the reader
 * is the daemon's `applyInputs`. The daemon archives an ended run's file inside `control/archive`.
 */

import { mkdir, readdir, readFile, rm, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { USAGE, WRITTEN, run } from '../../apps/cli/src/control.js'
import { questions, writeConfig } from '../../apps/cli/src/install-config.js'
import { boot } from '../../apps/daemon/src/main.js'
import { machineLocks } from '../../packages/locks/src/index.js'
import { RecordUnreadable, repository } from '../../packages/runtime/src/index.js'

let state = ''
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), 'positronic-fm-ln-13-'))
})
afterEach(async () => {
  await rm(state, { recursive: true, force: true })
})

const env = () => ({ XDG_STATE_HOME: state, POSITRONIC_INSTANCE: 'nova' })
const controls = () => join(state, 'positronic', 'nova', 'control')
const read = async (path: string) => repository('controlFile').read(path)

describe('FM-LN-13: a control file names the one run it is for', () => {
  it('refuses a stop that names no run, and writes nothing', async () => {
    const result = await run(['stop'], env())
    expect(result.code).toBe(USAGE)
    expect(result.stderr).toContain('--run is required')
    expect(await readdir(controls()).catch(() => [])).toEqual([])
  })

  it('writes a stop for each of two live runs as two files, each naming its own run', async () => {
    const night = await run(['stop', '--run', '2026-09-23-midnight'], env())
    const adHoc = await run(['stop', '--run', '2026-09-22-ad-hoc'], env())
    expect([night.code, adHoc.code]).toEqual([WRITTEN, WRITTEN])
    expect(await readdir(controls())).toHaveLength(2)
    expect(await read(night.stdout.trim())).toMatchObject({ runId: '2026-09-23-midnight' })
    expect(await read(adHoc.stdout.trim())).toMatchObject({ runId: '2026-09-22-ad-hoc' })
  })

  it('never reads a half-written file as a control', async () => {
    const path = join(controls(), 'half.json')
    await run(['stop', '--run', 'r'], env())
    await writeFile(path, '{"kind":"control","verb":"st')
    await expect(read(path)).rejects.toBeInstanceOf(RecordUnreadable)
  })

  it('leaves no draft beside a written file', async () => {
    await run(['stop', '--run', 'r'], env())
    const names = await readdir(controls())
    expect(names.filter((n) => n.startsWith('.'))).toEqual([])
    expect(JSON.parse(await readFile(join(controls(), names[0]!), 'utf8'))).toMatchObject({ runId: 'r' })
  })

  it('keeps a run id of `../escaped` in the record, and the file in the control folder', async () => {
    const result = await run(['stop', '--run', '../escaped'], env())
    expect(result.code).toBe(WRITTEN)
    expect(result.stdout.trim().startsWith(`${controls()}/`)).toBe(true)
    expect(await readdir(join(state, 'positronic', 'nova'))).toEqual(['control'])
  })

  it('refuses an instance name that would leave the state folder', async () => {
    const result = await run(['stop', '--run', 'r', '--instance', '../other'], env())
    expect(result.code).toBe(USAGE)
    expect(await readdir(state)).toEqual([])
  })

})

/**
 * A daemon session reading the same control folder `positronic stop` writes to. `shared` lets a
 * second run live beside the first; `restarted` is a new process finding the last one dead.
 */
const openSession = async (runId: string, how: { readonly lane?: string; readonly shared?: true; readonly restarted?: true } = {}) => {
  const home = join(state, 'home')
  const folder = join(state, 'instance')
  await mkdir(home, { recursive: true })
  await mkdir(folder, { recursive: true })
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true }, { name: 'day', at: '08:00', until: '23:00', on: true })
  await writeConfig(config)
  return boot(
    ['--config', folder, '--lane', how.lane ?? 'night', '--run', runId],
    { HOME: home, XDG_STATE_HOME: state },
    {
      locks: machineLocks({
        instance: config.name, root: join(state, 'positronic', 'machine', 'locks'),
        ...(how.restarted === undefined ? {} : { probe: { alive: () => false, startedAt: () => null } }),
      }),
      ...(how.shared === undefined ? {} : { instanceClaim: 'shared' as const }),
    },
  )
}

const openDaemon = async (runId: string) => {
  const session = await openSession(runId)
  const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
  const started = await session.log.append({
    kind: 'run.started', at: session.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null,
  })
  await session.log.append({
    kind: 'phase.entered', at: session.now, origin: { kind: 'schedule' }, causedBy: started.id, phase: 'armed', from: 'idle',
  })
  return session
}

describe('FM-LN-13: the daemon reads only the control files for its own run', () => {
  it('acts on a stop naming the live run and leaves another live run’s stop unread', async () => {
    const session = await openDaemon('night-run')
    try {
      const adHoc = await run(['stop', '--run', 'ad-hoc-run'], env())
      const own = await run(['stop', '--run', 'night-run'], env())
      expect([adHoc.code, own.code]).toEqual([WRITTEN, WRITTEN])

      const result = await session.readInputs()
      const events = await session.log.events()

      expect(events.filter((event) => event.kind === 'run.stopped')).toHaveLength(1)
      expect(events.find((event) => event.kind === 'control.foreign')).toMatchObject({
        path: adHoc.stdout.trim(),
        fileRunId: 'ad-hoc-run',
        readingRunId: 'night-run',
      })
      expect(events.find((event) => event.kind === 'control.received')).toMatchObject({ path: own.stdout.trim() })
      expect(result.state.stopped).not.toBeNull()
      // The other run's file stays where its own daemon will find it.
      expect(await readdir(controls())).toContain(adHoc.stdout.trim().split('/').pop())
    } finally {
      await session.close()
    }
  })

  it('does not stop a run for a file written for a different run', async () => {
    const session = await openDaemon('night-run')
    try {
      await run(['stop', '--run', 'ad-hoc-run'], env())
      const result = await session.readInputs()
      expect(result.applied).toBe(0)
      expect(result.state.stopped).toBeNull()
      expect((await session.log.events()).some((event) => event.kind === 'run.stopped')).toBe(false)
    } finally {
      await session.close()
    }
  })

  it('skips a half-written control file and reads it once complete', async () => {
    const session = await openDaemon('night-run')
    try {
      // The writer keeps its draft beside the file under a dotted `.tmp` name until the rename.
      const draft = join(controls(), '.001-stop.json.4242-abcd.tmp')
      await mkdir(controls(), { recursive: true })
      await writeFile(draft, '{"kind":"control","verb":"st')

      const before = await session.readInputs()
      expect(before.applied + before.refused).toBe(0)
      expect((await session.log.events()).filter((event) => event.kind.startsWith('control.'))).toEqual([])

      const written = await run(['stop', '--run', 'night-run'], env())
      expect(written.code).toBe(WRITTEN)
      const after = await session.readInputs()
      expect(after.applied).toBe(1)
      expect(after.state.stopped).not.toBeNull()
    } finally {
      await session.close()
    }
  })
})

/** Stop the run, then walk the daemon to Idle: a stopped run reports, and a local recap receipt lets it end. */
const endRun = async (session: Awaited<ReturnType<typeof openDaemon>>) => {
  await session.readInputs()
  const reporting = await session.nextDecision()
  expect(reporting.phase).toBe('reporting')
  await session.log.append({
    kind: 'recap.published', recap: 'night', at: session.now, origin: { kind: 'schedule' }, causedBy: null,
    receipt: { kind: 'local-only', localPath: '/tmp/recap.json', why: 'a guard stand-in' },
  } as never)
  const ended = await session.nextDecision()
  expect(ended.phase).toBe('idle')
  expect((await session.log.events()).some((event) => event.kind === 'run.ended')).toBe(true)
}

const archived = async (...parts: string[]): Promise<string[]> => (await readdir(join(controls(), 'archive', ...parts))).sort()

describe('FM-LN-13: an ended run’s control file is archived inside the archive', () => {
  it('moves the file the run acted on out of the control folder and into `archive`', async () => {
    const session = await openDaemon('night-run')
    try {
      const own = await run(['stop', '--run', 'night-run'], env())
      const name = own.stdout.trim().split('/').pop()!
      await endRun(session)

      expect(await readdir(controls())).not.toContain(name)
      expect(await archived('night-run')).toEqual([name])
    } finally {
      await session.close()
    }
  })

  it('leaves another live run’s file where its own daemon will find it', async () => {
    const session = await openDaemon('night-run')
    try {
      const adHoc = await run(['stop', '--run', 'ad-hoc-run'], env())
      await run(['stop', '--run', 'night-run'], env())
      await endRun(session)

      expect(await readdir(controls())).toContain(adHoc.stdout.trim().split('/').pop())
    } finally {
      await session.close()
    }
  })

  it('keeps a run id of `../x` inside the archive folder, and archives the file no run can read', async () => {
    // `boot` refuses such a run id, so no run reads this file: it can only wait in the folder.
    const orphan = await run(['stop', '--run', '../x'], env())
    const name = orphan.stdout.trim().split('/').pop()!
    const session = await openDaemon('night-run')
    try {
      await run(['stop', '--run', 'night-run'], env())
      await endRun(session)

      expect(await readdir(controls())).not.toContain(name)
      const inside = await readdir(join(controls(), 'archive'), { recursive: true })
      expect(inside.filter((entry) => entry.endsWith(name))).toHaveLength(1)
      // Nothing left the control folder: the instance folder holds `control` and the run logs only.
      expect(await readdir(join(state, 'positronic', 'nova'))).not.toContain('x')
      expect(await readdir(join(state, 'positronic'))).not.toContain('x')
    } finally {
      await session.close()
    }
  })
})

const stopsIn = async (session: Awaited<ReturnType<typeof openSession>>) =>
  (await session.log.events()).filter((event) => event.kind === 'run.stopped').length

describe('FM-LN-13: a control file reaches the run it names and no other', () => {
  it('stops each of two live runs only by its own file, whichever reads the folder first', async () => {
    const night = await openSession('night-run', { shared: true })
    const day = await openSession('day-run', { lane: 'day', shared: true })
    try {
      await run(['stop', '--run', 'day-run'], env())
      await night.readInputs()
      await day.readInputs()
      expect([await stopsIn(night), await stopsIn(day)]).toEqual([0, 1])

      await run(['stop', '--run', 'night-run'], env())
      await day.readInputs()
      await night.readInputs()
      expect([await stopsIn(night), await stopsIn(day)]).toEqual([1, 1])
    } finally {
      await day.close()
      await night.close()
    }
  })

  it('leaves the next run alone when a stop for the last one lands after it ended', async () => {
    const adHoc = await openDaemon('ad-hoc-run')
    await run(['stop', '--run', 'ad-hoc-run'], env())
    await endRun(adHoc)
    await adHoc.close()
    const late = await run(['stop', '--run', 'ad-hoc-run'], env())
    expect(late.code).toBe(WRITTEN)
    const name = late.stdout.trim().split('/').pop()!

    const night = await openSession('night-run')
    try {
      const read = await night.readInputs()
      expect(read.applied).toBe(0)
      expect(await stopsIn(night)).toBe(0)
      expect(await readdir(controls())).not.toContain(name)
      expect(await archived('ad-hoc-run')).toContain(name)
    } finally {
      await night.close()
    }
  })

  it('delivers a stop written while the run had no daemon, and only once', async () => {
    await (await openSession('night-run')).close()
    await run(['stop', '--run', 'night-run'], env())
    for (let restart = 0; restart < 2; restart += 1) {
      const session = await openSession('night-run', { restarted: true })
      try {
        await session.readInputs()
        expect(session.state.stopped).not.toBeNull()
        expect(await stopsIn(session)).toBe(1)
      } finally {
        await session.close()
      }
    }
  })

  it('rejects a hand-written stop that names no run, rather than take it as its own', async () => {
    const session = await openSession('night-run')
    try {
      await mkdir(controls(), { recursive: true })
      const stop = { kind: 'control', verb: 'stop', origin: { kind: 'human', via: 'cli' } }
      await writeFile(join(controls(), '001-absent.json'), JSON.stringify(stop))
      await writeFile(join(controls(), '002-null.json'), JSON.stringify({ ...stop, runId: null }))
      const read = await session.readInputs()
      expect([read.applied, read.refused]).toEqual([0, 2])
      expect(await stopsIn(session)).toBe(0)
      expect((await session.log.events()).filter((event) => event.kind === 'control.rejected')).toHaveLength(2)
    } finally {
      await session.close()
    }
  })
})
