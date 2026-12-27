import { chmod, copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { sourceId } from '../../../packages/deciding/src/index.js'
import { scratchDaemon } from './support/scratch-daemon.js'

it('fires once per matching minute across a restart', async () => {
  const daemon = await scratchDaemon('clock', [{ kind: 'clock', id: 'timer', cron: '*/2 23 * * 3' }])
  try {
    await daemon.session.readInputs()
    await daemon.restart()
    await daemon.session.readInputs()
    daemon.advance(60_000)
    await daemon.session.readInputs()
    expect(daemon.session.state.world.signals).toMatchObject([{ source: 'timer' }])
    daemon.advance(60_000)
    await daemon.session.readInputs()
    expect(daemon.session.state.world.signals).toHaveLength(2)
  } finally { await daemon.close() }
})

it('sees a file appear, go and come back once each, across a restart and a replaced log', async () => {
  const daemon = await scratchDaemon('returning', [{ kind: 'path', id: 'disk', glob: 'markers/*' }])
  const marker = join(daemon.folder, 'markers', 'note')
  const seen: string[] = []
  const looks = async (...news: string[]) => {
    seen.push(...news)
    for (let i = 0; i < 2; i++) {
      daemon.advance(1_000)
      await daemon.session.readInputs()
      expect(daemon.session.state.world.signals.map(({ kind }) => kind)).toEqual(seen)
      expect(daemon.session.state.world.paths).toEqual(seen.at(-1) === 'file-appeared' ? [marker] : [])
    }
  }
  /** The log goes on in a new file with the same lines, as a rotated or restored log does. */
  const replaceLog = async () => {
    const { path } = daemon.session.log
    await copyFile(path, `${path}.next`)
    await rename(`${path}.next`, path)
  }
  try {
    await mkdir(join(daemon.folder, 'markers'))
    await writeFile(marker, '')
    await looks('file-appeared')
    await replaceLog()
    await looks()
    await daemon.restart()
    await looks()
    await rm(marker)
    await looks('file-removed')
    await daemon.restart()
    await looks()
    await writeFile(marker, '')
    await looks('file-appeared')
    await replaceLog()
    await looks()
    await daemon.restart()
    await rm(marker)
    await looks('file-removed')
    await writeFile(marker, '')
    await looks('file-appeared')
  } finally { await daemon.close() }
})

it('records a nonzero exit and one failure, then leaves the one-shot command spent', async () => {
  const daemon = await scratchDaemon('process', [
    { kind: 'process', id: 'probe', command: process.execPath, args: ['-e', 'process.exit(7)'] },
    // Runs after the probe would have, so its second exit says a re-run had time to report.
    { kind: 'process', id: 'later', command: process.execPath, args: ['-e', ''], everyMs: 1000 },
  ])
  const exits = (source: string) => daemon.session.state.world.signals.filter(event => event.source === source)
  try {
    await vi.waitFor(async () => {
      await daemon.session.readInputs()
      expect(exits('probe')).toMatchObject([{ kind: 'process-exited', payload: { code: 7, signal: null } }])
      expect(exits('later')).toHaveLength(1)
    }, { timeout: 5000 })
    await daemon.restart()
    await daemon.session.readInputs()
    daemon.advance(1000)
    await vi.waitFor(async () => {
      await daemon.session.readInputs()
      expect(exits('later')).toHaveLength(2)
    }, { timeout: 5000 })
    await daemon.session.readInputs()
    expect(exits('probe')).toHaveLength(1)
    expect((await daemon.session.log.events()).filter(event => event.kind === 'source.failed'))
      .toMatchObject([{ source: 'probe' }])
  } finally { await daemon.close() }
})

it('reports a broken directory once until a successful read, even across restart', async () => {
  const daemon = await scratchDaemon('broken', [{ kind: 'path', id: 'disk', glob: 'markers/*' }])
  const folder = join(daemon.folder, 'markers')
  const failures = async () => (await daemon.session.log.events()).filter(event => event.kind === 'source.failed')
  try {
    await writeFile(folder, '')
    await daemon.session.readInputs()
    await daemon.restart()
    await daemon.session.readInputs()
    expect(await failures()).toMatchObject([{ source: 'disk' }])
    await rm(folder)
    await mkdir(folder)
    await daemon.session.readInputs()
    await rm(folder, { recursive: true })
    await writeFile(folder, '')
    await daemon.session.readInputs()
    await daemon.session.readInputs()
    expect(await failures()).toHaveLength(2)
  } finally { await daemon.close() }
})

it('keeps ticking beside a hung command and records its forced exit', async () => {
  const daemon = await scratchDaemon('hung', [
    { kind: 'process', id: 'slow', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
    { kind: 'clock', id: 'timer', cron: '* * * * *' },
  ])
  try {
    await daemon.session.readInputs()
    daemon.advance(60_000)
    await daemon.session.readInputs()
    expect(daemon.session.state.world.signals.map(event => event.source)).toEqual(['timer', 'timer'])
    await vi.waitFor(async () => {
      await daemon.session.readInputs()
      expect(daemon.session.state.world.signals.at(-1)).toMatchObject({
        source: 'slow', payload: { signal: 'SIGKILL', code: null },
      })
    }, { timeout: 15_000, interval: 250 })
  } finally { await daemon.close() }
})

it('repeats after exit and reports a new failure only after recovery', async () => {
  const daemon = await scratchDaemon('periodic', [{
    kind: 'process', id: 'probe', command: process.execPath, everyMs: 1000,
    args: ['-e', "process.exit(require('node:fs').existsSync('ready') ? 0 : 1)"],
  }])
  const read = async (count: number) => {
    await vi.waitFor(async () => {
      await daemon.session.readInputs()
      expect(daemon.session.state.world.signals).toHaveLength(count)
    }, { timeout: 5000 })
  }
  try {
    await read(1)
    daemon.advance(1000)
    await read(2)
    await writeFile(join(daemon.folder, 'ready'), '')
    daemon.advance(1000)
    await read(3)
    await rm(join(daemon.folder, 'ready'))
    daemon.advance(1000)
    await read(4)
    expect((await daemon.session.log.events()).filter(event => event.kind === 'source.failed')).toHaveLength(2)
  } finally { await daemon.close() }
})

it('reads a logged clean exit as a recovery when no recovery line follows it', async () => {
  // A daemon that dies between the two lines, or a log from before recoveries were written.
  const daemon = await scratchDaemon('unrecorded', [
    { kind: 'process', id: 'probe', command: process.execPath, args: ['-e', 'process.exit(1)'], everyMs: 1000 },
  ])
  const failures = async () => (await daemon.session.log.events()).filter(event => event.kind === 'source.failed')
  const exits = () => daemon.session.state.world.signals.length
  const read = async (count: number) => {
    await vi.waitFor(async () => {
      await daemon.session.readInputs()
      expect(exits()).toBe(count)
    }, { timeout: 5000 })
  }
  try {
    await read(1)
    const { now } = daemon.session
    await daemon.session.log.append({
      kind: 'source.emitted', at: now,
      event: { source: sourceId('probe'), at: now, kind: 'process-exited', payload: { code: 0, signal: null, ranForMs: 1 } },
    })
    await daemon.restart()
    daemon.advance(1000)
    await read(3)
    expect(await failures()).toHaveLength(2)
  } finally { await daemon.close() }
})

it('keeps reading beside an unreadable subfolder, and says so once', async () => {
  const daemon = await scratchDaemon('unreadable', [{ kind: 'path', id: 'disk', glob: 'in/**' }])
  const closed = join(daemon.folder, 'in', 'closed')
  const seen = () => daemon.session.state.world.signals.map(({ kind, payload }) => [kind, payload])
  const failures = async () => (await daemon.session.log.events()).filter(event => event.kind === 'source.failed')
  const appeared = (...path: string[]) => ['file-appeared', { path: join(daemon.folder, 'in', ...path) }]
  try {
    await mkdir(closed, { recursive: true })
    await writeFile(join(closed, 'held'), '')
    await daemon.session.readInputs()
    await chmod(closed, 0o000)
    await mkdir(join(daemon.folder, 'in', 'open'))
    await writeFile(join(daemon.folder, 'in', 'open', 'note'), '')
    await daemon.session.readInputs()
    // A file nobody can look for is not a file that was removed.
    expect(seen()).toEqual([appeared('closed', 'held'), appeared('open', 'note')])
    await daemon.restart()
    await daemon.session.readInputs()
    expect(await failures()).toMatchObject([{ source: 'disk' }])
    await chmod(closed, 0o700)
    await rm(join(closed, 'held'))
    await daemon.session.readInputs()
    expect(seen().at(-1)).toEqual(['file-removed', { path: join(closed, 'held') }])
    expect(await failures()).toHaveLength(1)
  } finally {
    await chmod(closed, 0o700).catch(() => {})
    await daemon.close()
  }
})

it('fires a clock once for a minute that had no input pass, running or restarted', async () => {
  // The run starts at 23:30, so the minute before it is not one the run missed.
  const daemon = await scratchDaemon('missed', [
    { kind: 'clock', id: 'before', cron: '29 23 * * *' },
    { kind: 'clock', id: 'awake', cron: '31 23 * * *' },
    { kind: 'clock', id: 'down', cron: '34,35 23 * * *' },
  ])
  const fired = () => daemon.session.state.world.signals.map(event => event.source)
  try {
    await daemon.session.readInputs()
    daemon.advance(2 * 60_000)
    await daemon.session.readInputs()
    await daemon.session.readInputs()
    expect(fired()).toEqual(['awake'])
    await daemon.session.close()
    daemon.advance(5 * 60_000)
    await daemon.restart()
    await daemon.session.readInputs()
    daemon.advance(60_000)
    await daemon.session.readInputs()
    expect(fired()).toEqual(['awake', 'down'])
  } finally { await daemon.close() }
})

it('remembers across a restart a recovery that emitted nothing', async () => {
  const daemon = await scratchDaemon('silent', [{ kind: 'path', id: 'disk', glob: 'markers/*' }])
  const folder = join(daemon.folder, 'markers')
  const failures = async () => (await daemon.session.log.events()).filter(event => event.kind === 'source.failed')
  try {
    await writeFile(folder, '')
    await daemon.session.readInputs()
    await rm(folder)
    await mkdir(folder)
    await daemon.session.readInputs()
    await rm(folder, { recursive: true })
    await writeFile(folder, '')
    await daemon.restart()
    await daemon.session.readInputs()
    expect(await failures()).toHaveLength(2)
  } finally { await daemon.close() }
})
