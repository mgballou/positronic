import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { closeScratchRelease, scratchInstall } from './scratch-install.js'
import { readmeRoutes } from './readme-routes.js'
import { readConfig, writeConfig, HARNESSES } from '../src/install-config.js'

afterAll(closeScratchRelease)

// Scratch installs exceeded two minutes at the measured peak load; keep each test bounded at five minutes.
const firstWakeTimeouts: Record<(typeof HARNESSES)[number], number> = {
  claude: 300_000,
  cursor: 300_000,
  copilot: 300_000,
  codex: 300_000,
  pi: 300_000,
  opencode: 300_000,
  agy: 300_000,
}

for (const harness of HARNESSES) {
  test(`scratch-home steps 1–7 and first wake on ${harness}, ${process.platform}`, async () => {
    const scratch = await scratchInstall()
    try {
      const route = readmeRoutes(await readFile('SETUP.md', 'utf8')).find(route => route.name === 'install')!
      const output = scratch.execute(route.code, `nova\n${scratch.folder}\n${harness}\n\n\n`)
      expect(output).toContain(`uses ${harness}`)
      expect(output).not.toMatch(/^red /m)
      for (const question of ['Name:', 'Folder:', 'Chat harness (', 'Task harnesses (', 'Lanes (']) expect(output.split(question)).toHaveLength(2)
      const config = await readConfig(scratch.folder)
      expect(config.chat.harness).toBe(harness)
      expect(config.tasks.harnesses).toEqual([harness])
      expect(config.lanes).toEqual([])
      expect(config.seeds.rate).toBe(4)
      expect(await readFile(join(scratch.home, '.agents/skills/asking-nova/SKILL.md'), 'utf8')).toContain('name: asking-nova')
      expect(await readFile(join(config.roots[harness], 'skills/asking-nova/SKILL.md'), 'utf8')).toContain('--session nova')
      expect(JSON.parse(await readFile(join(scratch.home, '.local/state/positronic/nova/first-wake.json'), 'utf8')).complete).toBe(true)
      const calls = (await readFile(scratch.env['POSITRONIC_TEST_LOG']!, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { tool?: string; args?: string[]; home?: string; firstWake?: string })
      for (const call of calls.filter(call => call.tool)) expect(call.home).toBe(scratch.home)
      for (const call of calls.filter(call => call.tool === 'herdr' && !call.args?.includes('--version'))) expect(call.args?.slice(0, 2)).toEqual(['--session', 'nova'])
      expect(calls.find(call => call.firstWake)?.firstWake).toContain('# fail 0')
      expect(calls.some(call => call.args?.includes('clone'))).toBe(false)
      expect(calls.some(call => call.tool === 'launchctl' && call.args?.includes('bootstrap') || call.tool === 'systemctl' && call.args?.includes('enable'))).toBe(false)
      expect(scratch.execute('positronic --help')).toContain('usage: positronic')
    } finally { await scratch.close() }
  }, firstWakeTimeouts[harness])
}

// Reruns make several subprocess calls and need the same loaded-machine budget.
test('rerun removes old jobs, preserves personalization and refuses foreign or malformed configs', async () => {
  const scratch = await scratchInstall()
  try {
    const route = readmeRoutes(await readFile('SETUP.md', 'utf8')).find(route => route.name === 'install')!
    scratch.execute(route.code, `nova\n${scratch.folder}\ncodex\n\nnight@23:00-07:00\n`)
    const directory = process.platform === 'darwin' ? join(scratch.home, 'Library/LaunchAgents') : join(scratch.home, '.config/systemd/user')
    expect((await readdir(directory)).length).toBeGreaterThan(0)
    const before = await readConfig(scratch.folder)
    before.scope.recall = join(scratch.root, 'custom-index')
    await mkdir(before.scope.recall)
    await writeConfig(before)
    await writeFile(join(scratch.folder, 'FIRST-WAKE.md'), 'personal instructions')
    expect(scratch.execute('positronic init --force\npositronic doctor --folder "$INSTANCE_FOLDER"')).not.toMatch(/^red /m)
    expect(await readdir(directory)).toEqual([])
    const after = await readConfig(scratch.folder)
    expect(after.seeds).toEqual(before.seeds)
    expect(after.scope).toEqual(before.scope)
    expect(await readFile(join(scratch.folder, 'FIRST-WAKE.md'), 'utf8')).toBe('personal instructions')
    await writeFile(join(scratch.folder, 'positronic.config.json'), '{}')
    expect(() => scratch.execute('positronic doctor --folder "$INSTANCE_FOLDER"')).toThrow()
  } finally { await scratch.close() }
}, 300_000)

test('the install suite is in the configured PR gate', async () => {
  const check = await readFile('.github/workflows/check.yml', 'utf8')
  const workflow = await readFile('.github/workflows/check-jobs.yml', 'utf8')
  expect(check).toContain('pull_request:')
  expect(check).toContain('uses: ./.github/workflows/check-jobs.yml')
  expect(check).toContain('needs: [check-jobs]')
  expect(workflow).toContain('runs-on: ubuntu-latest')
  expect(workflow).toContain('pnpm exec vitest run --shard=${{ matrix.shard }}/${{ strategy.job-total }}')
  expect(workflow).toContain('tests including scratch installs')
  // The install suite runs against the wall clock, so it leaves the shards for the live job,
  // which runs scripts/live-timing-tests.js one file at a time.
  expect(workflow).toContain('pnpm exec vitest run --config vitest.live.config.ts --shard=${{ matrix.shard }}/${{ strategy.job-total }}')
  expect(await readFile('scripts/live-timing-tests.js', 'utf8')).toContain('"apps/cli/test/install.test.ts"')
  expect(await readFile('vitest.live.config.ts', 'utf8')).toContain('include: LIVE_TIMING_TESTS')
})
