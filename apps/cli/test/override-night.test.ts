import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { run as control } from '../src/control.js'
import { init } from '../src/install.js'
import { installFixture } from './install-fixture.js'

// Local wall times, so the lane's window reads the same in every zone.
const at = (day: number, hour: number): (() => number) => () => new Date(2026, 11, day, hour, 30).getTime()
const nobody = async (): Promise<null> => null

/** A registered instance whose night lane runs from 22:00 to 07:00. */
async function overnight() {
  const fixture = await installFixture()
  await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
  const path = join(fixture.folder, 'positronic.config.json')
  const config = JSON.parse(await readFile(path, 'utf8')) as object
  await writeFile(path, JSON.stringify({ ...config, lanes: [{ name: 'night', at: '22:00', until: '07:00', on: true }] }))
  const arm = (night: string, now: () => number, instance = 'nova') =>
    control(['override-week', '--lane', 'night', '--for', night, '--instance', instance], { HOME: fixture.home }, now, nobody)
  return { fixture, arm }
}

test('after midnight, the night that is still running can be armed', async () => {
  const { fixture, arm } = await overnight()
  try {
    const result = await arm('2026-12-07', at(8, 0))
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('override-week-night-2026-12-07.json')
  } finally { await fixture.close() }
})

test('a night whose window has closed is refused, and so is one before the running night', async () => {
  const { fixture, arm } = await overnight()
  try {
    expect((await arm('2026-12-07', at(8, 8))).stderr).toBe("2026-12-07 has gone; arm tonight or the lane's next run\n")
    expect((await arm('2026-12-06', at(8, 0))).code).toBe(1)
    expect((await arm('2026-12-08', at(8, 8))).code).toBe(0)
  } finally { await fixture.close() }
})

test('an instance this machine has not listed keeps to the calendar date', async () => {
  const { fixture, arm } = await overnight()
  try {
    expect((await arm('2026-12-07', at(8, 0), 'other')).code).toBe(1)
    expect((await arm('2026-12-08', at(8, 0), 'other')).code).toBe(0)
  } finally { await fixture.close() }
})
