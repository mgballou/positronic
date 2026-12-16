import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { run as control } from '../src/control.js'
import { init } from '../src/install.js'
import { installFixture } from './install-fixture.js'

// Local wall times, so the lane's window reads the same in every zone.
const at = (day: number, hour: number): (() => number) => () => new Date(2026, 11, day, hour, 30).getTime()
const nobody = async (): Promise<null> => null

/**
 * A registered instance whose night lane runs from 22:00 to 07:00. Every state path sits under the
 * fixture: `home` alone gives the state root `<home>/.local/state`, `state` names one of its own.
 */
async function overnight(state: 'home' | 'xdg' = 'xdg') {
  const fixture = await installFixture()
  const env = state === 'xdg' ? { HOME: fixture.home, XDG_STATE_HOME: join(fixture.home, 'state') } : { HOME: fixture.home }
  const stateRoot = state === 'xdg' ? join(fixture.home, 'state') : join(fixture.home, '.local', 'state')
  await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', env)
  const path = join(fixture.folder, 'positronic.config.json')
  const config = JSON.parse(await readFile(path, 'utf8')) as object
  await writeFile(path, JSON.stringify({ ...config, lanes: [{ name: 'night', at: '22:00', until: '07:00', on: true }] }))
  const arm = (night: string, now: () => number, instance = 'nova') =>
    control(['override-week', '--lane', 'night', '--for', night, '--instance', instance], env, now, nobody)
  return { fixture, arm, armed: join(stateRoot, 'positronic', 'nova', 'armed') }
}

test('after midnight, the night that is still running can be armed', async () => {
  const { fixture, arm, armed } = await overnight()
  try {
    const result = await arm('2026-12-07', at(8, 0))
    const file = join(armed, 'override-week-night-2026-12-07.json')
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(`${file}\n`)
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ kind: 'armed-override', lane: 'night', night: '2026-12-07' })
  } finally { await fixture.close() }
})

test('with only HOME set, the arming lands under that home and nowhere else', async () => {
  const { fixture, arm, armed } = await overnight('home')
  try {
    const result = await arm('2026-12-07', at(8, 0))
    expect(result.stdout).toBe(`${join(armed, 'override-week-night-2026-12-07.json')}\n`)
    expect(await readdir(armed)).toEqual(['override-week-night-2026-12-07.json'])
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
