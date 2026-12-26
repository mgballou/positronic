import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import type { Command } from '../src/command.js'
import { doctor } from '../src/doctor.js'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { schedule } from '../src/schedule-command.js'
import { upgrade } from '../src/upgrade.js'
import { installFixture } from './install-fixture.js'

// One stub for every tool. The scheduler remembers which jobs are loaded, as a real one does, and
// herdr answers for the run pane only while the `pane-up` file exists.
const stub = `#!/bin/sh
state="$STUB_STATE"
for last; do :; done
case "$(basename "$0") $*" in
  herdr*" get "*-runner) [ -e "$state/pane-up" ] || exit 1
    printf '{"result":{"agent":{"name":"%s","agent":"claude","interactive_ready":true,"agent_status":"idle"}}}' "$last" ;;
  systemctl*" enable --now "*) : > "$state/$last" ;;
  systemctl*" disable --now "*) rm -f "$state/$last" ;;
  systemctl*" is-enabled "*) if [ -e "$state/$last" ]; then echo enabled; else echo disabled; exit 1; fi ;;
  systemctl*" is-active "*) if [ -e "$state/$last" ]; then echo active; else echo inactive; exit 3; fi ;;
  "launchctl bootstrap "*) : > "$state/$(basename "$last" .plist)" ;;
  "launchctl bootout "*) rm -f "$state/$(basename "$last")" ;;
  "launchctl print "*) [ -e "$state/$(basename "$last")" ] || { echo 'Could not find service' >&2; exit 113; } ;;
esac
exit 0
`

test('after an upgrade that holds the lane, doctor says it will not fire and the printed command loads it', async () => {
  const fixture = await installFixture({ home: 'home with spaces' })
  try {
    const { root, home, folder, pkg } = fixture
    // The installed release runs this checkout's CLI, so the printed command goes through the real one.
    const loader = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href
    await writeFile(join(pkg, 'bin/positronic.mjs'), `#!/bin/sh\nexec '${process.execPath}' --import '${loader}' '${resolve('apps/cli/src/bin.ts')}' "$@"\n`)
    const tools = join(root, 'tools')
    const state = join(root, 'scheduler-state')
    await mkdir(tools)
    await mkdir(state)
    await writeFile(join(tools, 'stub'), stub, { mode: 0o755 })
    for (const tool of ['herdr', 'systemctl', 'launchctl', 'loginctl']) await symlink('stub', join(tools, tool))
    // An older command first on PATH: a printed command that used it would fail.
    await writeFile(join(tools, 'positronic'), '#!/bin/sh\nexit 91\n', { mode: 0o755 })
    const env = { HOME: home, STUB_STATE: state, PATH: [tools, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) }
    const run: Command = (program, args, cwd) => ['systemctl', 'launchctl', 'loginctl'].includes(program) || (program === 'herdr' && (args.at(-1) ?? '').endsWith('-runner'))
      ? execFileSync(join(tools, program), args, { env, encoding: 'utf8', stdio: 'pipe' })
      : fixture.run(program, args, cwd)
    const laneLine = async (): Promise<string | undefined> => (await doctor(folder, home, run, pkg, {})).stdout.split('\n').find(line => /^\w+ lane job night/.test(line))

    await init([], fixture.ask(), home, fixture.run, pkg, '24.0.0', {})
    await writeConfig({ ...await readConfig(folder), lanes: [{ name: 'night', at: '23:00', until: '07:00', on: true }] })
    await writeFile(join(state, 'pane-up'), '')
    expect(await schedule(await readConfig(folder), home, run, pkg)).toBe('Lane jobs loaded.\n')
    expect(await laneLine()).toBe('green lane job night')

    await rm(join(state, 'pane-up'))
    const upgraded = await upgrade(folder, home, {}, true, pkg, run)
    expect(upgraded.code).toBe(0)
    expect(await laneLine()).toMatch(process.platform === 'darwin' ? /^warn lane job night: not loaded;/ : /^warn lane job night: held: /)

    const printed = /Lane jobs held; fix: start the run pane and wait for it to answer, then run (.+)\n/.exec(upgraded.stdout)?.[1]
    expect(printed).toBeTruthy()
    const paste = () => spawnSync('/bin/sh', ['-c', printed!], { cwd: root, env, encoding: 'utf8', timeout: 30_000 })
    const early = paste()
    expect(early.status, early.stderr).toBe(0)
    expect(early.stdout).toBe(`Lane jobs held; fix: start the run pane and wait for it to answer, then run ${printed}\n`)
    await writeFile(join(state, 'pane-up'), '')
    const loaded = paste()
    expect(loaded.status, loaded.stderr).toBe(0)
    expect(loaded.stdout).toBe('Lane jobs loaded.\n')
    expect(await laneLine()).toBe('green lane job night')
  } finally { await fixture.close() }
}, 90_000)
