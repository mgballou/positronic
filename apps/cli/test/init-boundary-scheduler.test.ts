import { chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import type { InstallConfig } from '../src/install-config.js'
import type { SchedulerPlatform } from '../src/scheduler-files.js'
import { jobDirectory } from '../src/scheduler-files.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const cli = join(repo, 'apps/cli/src/bin.ts')
const platform: SchedulerPlatform = process.platform === 'darwin' ? 'darwin' : 'linux'
const jobExtension = platform === 'darwin' ? 'plist' : 'service'

function schedulerLoaded(log: string): boolean {
  return log.split('\n').some(line => line.startsWith('launchctl bootstrap') || line.startsWith('systemctl --user enable --now'))
}

async function executable(path: string, contents: string): Promise<void> {
  await writeFile(path, contents)
  await chmod(path, 0o755)
}

function timeAfter(date: Date, hours: number): string {
  const later = new Date(date.getTime() + hours * 60 * 60 * 1000)
  return `${String(later.getHours()).padStart(2, '0')}:${String(later.getMinutes()).padStart(2, '0')}`
}

test('real CLI scheduling waits for a pane, wakes by wall clock, and disabling the last lane removes its job', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-init-scheduler-'))
  const tools = join(home, 'tools')
  const instance = join(home, 'instance')
  const log = join(home, 'tool-calls.log')
  const now = new Date()
  const at = timeAfter(new Date(now.getTime() - 5 * 60 * 1000), 0)
  const until = timeAfter(now, 3)
  const lane = { name: 'night', at, until, on: true }
  const config: InstallConfig = {
    name: 'test', folder: instance, session: 'test', chat: { harness: 'codex' }, tasks: { harnesses: ['codex'] }, lanes: [lane],
    recall: false, seeds: { rate: 1, ceiling: 1 },
    roots: {
      claude: join(home, '.config/positronic/test/claude'), cursor: join(home, '.config/positronic/test/cursor'),
      copilot: join(home, '.config/positronic/test/copilot'), codex: join(home, '.config/positronic/test/codex'),
      pi: join(home, '.config/positronic/test/pi'), opencode: join(home, '.config/positronic/test/opencode'),
      agy: join(home, '.config/positronic/test/agy'),
    },
    runtime: join(home, 'positronic.mjs'),
    scope: { repos: [instance], recall: join(instance, 'recall'), vault: join(instance, 'vault') },
  }

  try {
    await mkdir(tools, { recursive: true })
    await mkdir(instance, { recursive: true })
    await executable(join(tools, 'herdr'), `#!/bin/sh\nprintf 'herdr %s\\n' "$*" >> "$POSITRONIC_STUB_LOG"\nif [ "$1" = "--version" ]; then echo 'herdr test'; exit 0; fi\ncase " $* " in\n  *" agent get "*) if [ "$POSITRONIC_STUB_READY" = "true" ]; then echo '{"result":{"agent":{"name":"test-runner","interactive_ready":true,"agent_status":"idle","agent":"codex","cwd":"'"$POSITRONIC_TEST_INSTANCE"'"}}}'; else echo '{"result":{"agent":{"interactive_ready":false,"agent_status":"idle"}}}'; fi ;;\n  *" agent list "*) echo '{"result":{"agents":[]}}' ;;\n  *" workspace create "*) echo '{"result":{"root_pane":{"pane_id":"stub-pane"}}}' ;;\n  *) echo '{"result":{}}' ;;\nesac\n`)
    for (const tool of ['launchctl', 'systemctl', 'loginctl']) await executable(join(tools, tool), `#!/bin/sh\nprintf '${tool} %s\\n' "$*" >> "$POSITRONIC_STUB_LOG"\nexit 0\n`)
    await executable(join(tools, 'git'), `#!/bin/sh\ncase "$*" in\n  '--version') echo 'git version test' ;;\n  'config user.name') echo 'Scratch User' ;;\n  'config user.email') echo 'scratch@example.test' ;;\n  'rev-parse HEAD') echo '0123456789abcdef0123456789abcdef01234567' ;;\n  'rev-parse --abbrev-ref HEAD') echo 'fixture' ;;\n  'describe --tags --exact-match') echo 'v0.1.0' ;;\n  *) exit 0 ;;\nesac\n`)
    await executable(join(tools, 'codex'), `#!/bin/sh\necho 'codex test'\n`)
    await symlink(process.execPath, join(tools, 'node'))
    await writeFile(join(instance, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, 'xdg/config'),
      XDG_DATA_HOME: join(home, 'xdg/data'),
      XDG_STATE_HOME: join(home, 'xdg/state'),
      PATH: `${tools}:${process.env.PATH ?? ''}`,
      POSITRONIC_STUB_LOG: log,
      POSITRONIC_TEST_INSTANCE: instance,
      POSITRONIC_STUB_READY: 'false',
    }
    const invoke = (args: string[], input?: string) => spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], {
      cwd: repo, env, input, encoding: 'utf8', timeout: 30_000,
    })

    const held = invoke(['schedule', '--folder', instance])
    expect(held.status, held.stderr).toBe(0)
    expect(held.stdout).toContain('Lane jobs held')
    expect(await readFile(join(jobDirectory(home, platform), `dev.positronic.test.night.${jobExtension}`), 'utf8')).not.toContain('/Cellar/')
    expect(schedulerLoaded(await readFile(log, 'utf8'))).toBe(false)

    env.POSITRONIC_STUB_READY = 'true'
    const loaded = invoke(['schedule', '--folder', instance])
    expect(loaded.status, loaded.stderr).toBe(0)
    expect(loaded.stdout).toContain('Lane jobs loaded')
    expect(schedulerLoaded(await readFile(log, 'utf8'))).toBe(true)

    const wake = invoke(['wake', '--folder', instance, '--lane', 'night'])
    expect(wake.status, wake.stderr).toBe(0)
    expect(wake.stdout).toContain('Lane night delivered')
    expect((await readFile(log, 'utf8')).split('\n').some(line => line.includes('agent prompt'))).toBe(true)

    config.lanes[0]!.until = timeAfter(new Date(), 1)
    await writeFile(join(instance, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
    const skipped = invoke(['wake', '--folder', instance, '--lane', 'night'])
    expect(skipped.status, skipped.stderr).toBe(0)
    expect(skipped.stdout).toContain('Lane skipped: fewer than 2 hours remain')
    expect((await readFile(log, 'utf8')).split('\n').filter(line => line.includes('agent prompt'))).toHaveLength(1)

    const disabled = invoke(['lane', 'off', 'night', '--folder', instance])
    expect(disabled.status, disabled.stderr).toBe(0)
    expect(disabled.stdout).toContain('No lane jobs.')
    expect(JSON.parse(await readFile(join(instance, 'positronic.config.json'), 'utf8')).lanes[0].on).toBe(false)
    expect((await readdir(jobDirectory(home, platform))).filter(file => file.startsWith('dev.positronic.test.'))).toEqual([])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('positronic init rerun with no lanes removes the previously installed job', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-init-boundary-'))
  const tools = join(home, 'tools')
  const instance = join(home, 'instance')
  const release = join(home, 'release')
  const log = join(home, 'tool-calls.log')
  const now = new Date()
  const at = timeAfter(new Date(now.getTime() - 5 * 60 * 1000), 0)
  const until = timeAfter(now, 3)
  try {
    await mkdir(tools, { recursive: true })
    await executable(join(tools, 'herdr'), `#!/bin/sh\nprintf 'herdr %s\\n' "$*" >> "$POSITRONIC_STUB_LOG"\nif [ "$1" = "--version" ]; then echo 'herdr test'; exit 0; fi\nlast=''\nfor arg in "$@"; do last="$arg"; done\ncase " $* " in\n  *" agent get "*) if [ "$POSITRONIC_STUB_READY" = "true" ]; then printf '{"result":{"agent":{"name":"%s","interactive_ready":true,"agent_status":"idle","agent":"codex","cwd":"%s"}}}\\n' "$last" "$POSITRONIC_TEST_INSTANCE"; else echo '{"result":{"agent":{"interactive_ready":false,"agent_status":"idle"}}}'; fi ;;\n  *" agent list "*) echo '{"result":{"agents":[]}}' ;;\n  *" workspace create "*) echo '{"result":{"root_pane":{"pane_id":"stub-pane"}}}' ;;\n  *) echo '{"result":{}}' ;;\nesac\n`)
    for (const tool of ['launchctl', 'systemctl', 'loginctl']) await executable(join(tools, tool), `#!/bin/sh\nprintf '${tool} %s\\n' "$*" >> "$POSITRONIC_STUB_LOG"\nexit 0\n`)
    await executable(join(tools, 'git'), `#!/bin/sh\ncase "$*" in\n  '--version') echo 'git version test' ;;\n  'config user.name') echo 'Scratch User' ;;\n  'config user.email') echo 'scratch@example.test' ;;\n  'rev-parse HEAD') echo '0123456789abcdef0123456789abcdef01234567' ;;\n  'rev-parse --abbrev-ref HEAD') echo 'fixture' ;;\n  'describe --tags --exact-match') echo 'v0.1.0' ;;\n  *) exit 0 ;;\nesac\n`)
    await executable(join(tools, 'codex'), `#!/bin/sh\necho 'codex test'\n`)
    await symlink(process.execPath, join(tools, 'node'))
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, 'xdg/config'),
      XDG_DATA_HOME: join(home, 'xdg/data'),
      XDG_STATE_HOME: join(home, 'xdg/state'),
      PATH: `${tools}:${process.env.PATH ?? ''}`,
      POSITRONIC_STUB_LOG: log,
      POSITRONIC_TEST_INSTANCE: instance,
      POSITRONIC_STUB_READY: 'false',
    }
    const build = spawnSync(process.execPath, ['scripts/build-release.mjs', release], { cwd: repo, env, encoding: 'utf8', timeout: 120_000 })
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0)
    const packagedCli = join(release, 'package/bin/positronic.mjs')
    const packagedSkeleton = join(release, 'package/skeleton')
    const invoke = (args: string[], input?: string) => spawnSync(process.execPath, [packagedCli, ...args], {
      cwd: repo, env, input, encoding: 'utf8', timeout: 30_000,
    })
    const answers = `test\n${instance}\ncodex\n\nnight@${at}-${until}\n`
    const initial = invoke(['init', '--from', packagedSkeleton], answers)
    expect(initial.status, `${initial.stdout}\n${initial.stderr}`).toBe(1)
    expect(await readFile(join(jobDirectory(home, platform), `dev.positronic.test.night.${jobExtension}`), 'utf8')).not.toContain('/Cellar/')
    expect(schedulerLoaded(await readFile(log, 'utf8'))).toBe(false)

    env.POSITRONIC_STUB_READY = 'true'
    const loaded = invoke(['schedule', '--folder', instance])
    expect(loaded.status, loaded.stderr).toBe(0)
    expect(loaded.stdout).toContain('Lane jobs loaded')
    const wake = invoke(['wake', '--folder', instance, '--lane', 'night'])
    expect(wake.status, wake.stderr).toBe(0)
    expect(wake.stdout).toContain('Lane night delivered')

    const rerun = invoke(['init', '--force', '--from', packagedSkeleton], `test\n${instance}\ncodex\n\nnone\n`)
    expect(rerun.status, `${rerun.stdout}\n${rerun.stderr}`).toBe(0)
    expect(rerun.stdout).toContain('No lane jobs.')
    expect(JSON.parse(await readFile(join(instance, 'positronic.config.json'), 'utf8')).lanes).toEqual([])
    expect((await readdir(jobDirectory(home, platform))).filter(file => file.startsWith('dev.positronic.test.'))).toEqual([])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
