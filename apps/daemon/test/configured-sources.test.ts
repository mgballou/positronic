import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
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
  ])
  try {
    await vi.waitFor(async () => {
      await daemon.session.readInputs()
      expect(daemon.session.state.world.signals).toMatchObject([
        { source: 'probe', kind: 'process-exited', payload: { code: 7, signal: null } },
      ])
    }, { timeout: 5000 })
    await daemon.restart()
    await daemon.session.readInputs()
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
