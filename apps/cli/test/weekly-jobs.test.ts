import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { jobFiles } from '../src/scheduler-files.js'
import { reconcileJobs } from '../src/scheduler.js'
import { questions } from '../src/install-config.js'

it('installs the persistent weekly entry without a legacy inference pane, then stops its service on disable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-weekly-jobs-'))
  try {
    const answers = ['nova', join(root, 'instance'), 'claude', '', 'daily@09:00-17:00']
    const config = await questions(async () => answers.shift()!, root)
    config.lanes[0]!.weekly = { template: join(root, 'weekly.json'), queue: join(root, 'queue.json') }
    const jobs = jobFiles(config, config.lanes[0]!, '/node', '/cli', 'linux')
    const service = jobs['dev.positronic.nova.daily.service']!
    expect(service).toContain('Type=simple\nRestart=on-failure')
    expect(service).toContain('"schedule" "run" "--folder"')
    const calls: string[][] = []
    const run = (program: string, args: string[]) => { calls.push([program, ...args]); return '{}' }
    expect(await reconcileJobs(config, root, 'linux', '/node', '/cli', run)).toBe('Lane jobs loaded.\n')
    expect(calls.some(call => call[0] === 'herdr')).toBe(false)
    config.lanes[0]!.on = false
    expect(await reconcileJobs(config, root, 'linux', '/node', '/cli', run)).toBe('No lane jobs.\n')
    expect(calls).toContainEqual(['systemctl', '--user', 'stop', 'dev.positronic.nova.daily.service'])
    expect(calls).toContainEqual(['systemctl', '--user', 'disable', '--now', 'dev.positronic.nova.daily.timer'])
  } finally { await rm(root, { recursive: true, force: true }) }
})
