import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { InstallConfig } from '../src/install-config.js'
import { reconcileJobs } from '../src/scheduler.js'
import { jobDirectory } from '../src/scheduler-files.js'

/**
 * An adopted instance can keep jobs of its own under Positronic's prefix: its units may all sit under
 * `dev.positronic.<instance>.*`, its night lane named so that Positronic rewrites it in place, and its
 * refresh, sweep and broker units beside it. Reconciling the night lane must leave those others alone,
 * and still remove a lane job Positronic wrote and no longer schedules.
 */
const readyReply = JSON.stringify({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } })

function config(folder: string): InstallConfig {
  return {
    name: 'nova', folder, session: 'nova', chat: { harness: 'codex' }, tasks: { harnesses: ['codex'] },
    lanes: [{ name: 'night', at: '20:30', until: '07:00', on: true, refill: true }, { name: 'daily', at: '11:00', until: '18:00', on: false, refill: true }],
    recall: false, seeds: { rate: 1, ceiling: 1 },
    roots: { claude: '', cursor: '', copilot: '', codex: '', pi: '', opencode: '', agy: '' },
    scope: { repos: [folder], recall: join(folder, 'recall'), vault: join(folder, 'vault') },
  }
}

for (const platform of ['linux', 'darwin'] as const) {
  test(`${platform}: reconciling a lane keeps an adopted instance's own units under the same prefix`, async () => {
    const home = await mkdtemp(join(tmpdir(), 'positronic-foreign-units-'))
    const folder = join(home, 'nova')
    const directory = jobDirectory(home, platform)
    await mkdir(directory, { recursive: true })
    const ext = platform === 'linux' ? ['service', 'timer'] : ['plist']
    const legacyPlist = (what: string) => `<?xml version="1.0"?>\n<plist version="1.0"><dict><key>Label</key><string>dev.positronic.nova.${what}</string><key>ProgramArguments</key><array><string>/usr/bin/python3</string><string>${folder}/scripts/${what}.py</string></array><key>WorkingDirectory</key><string>${folder}</string></dict></plist>\n`
    const own: Record<string, string> = {}
    for (const what of ['refresh', 'sweep', 'daily']) {
      for (const kind of ext) own[`dev.positronic.nova.${what}.${kind}`] = kind === 'plist' ? legacyPlist(what) : `[Unit]\nDescription=Legacy ${what}\n[Service]\nWorkingDirectory=${folder}\nExecStart=/usr/bin/python3 ${folder}/scripts/${what}.py\n`
    }
    own[platform === 'linux' ? 'dev.positronic.nova.codex-broker.service' : 'dev.positronic.nova.codex-broker.plist'] = platform === 'linux' ? '[Unit]\nDescription=Host-side broker\n' : legacyPlist('codex-broker')
    const stale = platform === 'linux' ? 'dev.positronic.nova.old.service' : 'dev.positronic.nova.old.plist'
    const staleText = platform === 'linux'
      ? `[Unit]\nDescription=Positronic nova old\n[Service]\nWorkingDirectory=${folder}\nExecStart="/node" "/cli.mjs" "wake" "--folder" "${folder}" "--lane" "old"\n`
      : `<plist version="1.0"><dict><key>ProgramArguments</key><array><string>/node</string><string>/cli.mjs</string><string>wake</string><string>--folder</string><string>${folder}</string><string>--lane</string><string>old</string></array></dict></plist>\n`
    try {
      for (const [file, text] of Object.entries({ ...own, [stale]: staleText })) await writeFile(join(directory, file), text)
      const calls: string[] = []
      const run = (program: string, args: readonly string[]) => { calls.push(`${program} ${args.join(' ')}`); return program === 'herdr' ? readyReply : '' }
      expect(await reconcileJobs(config(folder), home, platform, '/node', '/cli.mjs', run, '501', '/usr/bin')).toBe('Lane jobs loaded.\n')
      const left = await readdir(directory)
      for (const [file, text] of Object.entries(own)) {
        expect(left, file).toContain(file)
        expect(await readFile(join(directory, file), 'utf8')).toBe(text)
        expect(calls.filter(call => call.includes(file)), file).toEqual([])
      }
      expect(left).not.toContain(stale)
      expect(left).toContain(platform === 'linux' ? 'dev.positronic.nova.night.timer' : 'dev.positronic.nova.night.plist')
    } finally { await rm(home, { recursive: true, force: true }) }
  })
}
