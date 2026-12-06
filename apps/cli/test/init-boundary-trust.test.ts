import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { closeScratchRelease, scratchInstall } from './scratch-install.js'

afterAll(closeScratchRelease)

test('positronic init commits with identity and starts Codex with its instance folder trusted', async () => {
  const scratch = await scratchInstall()
  try {
    scratch.env['POSITRONIC_TEST_REQUIRE_TRUST'] = '1'
    scratch.env['POSITRONIC_TEST_TRUST_FOLDER'] = scratch.folder
    await writeFile(join(scratch.home, '.claude.json'), '{}\n')
    const output = scratch.execute(
      'npx --yes --package "$POSITRONIC_TARBALL" positronic init',
      `nova\n${scratch.folder}\ncodex\n\n\n`,
    )

    expect(output).toContain(`Installed nova in ${scratch.folder}`)
    expect(output).not.toContain('accept trust')

    const trustConfig = await readFile(join(scratch.home, '.codex/config.toml'), 'utf8')
    expect(trustConfig).toContain(`[projects.${JSON.stringify(scratch.folder)}]\ntrust_level = "trusted"`)
    const claudeTrust = JSON.parse(await readFile(join(scratch.home, '.claude.json'), 'utf8')) as {
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>
    }
    expect(claudeTrust.projects?.[scratch.folder]?.hasTrustDialogAccepted).toBe(true)

    const identity = execFileSync('/usr/bin/git', ['-C', scratch.folder, 'log', '-1', '--format=%an <%ae>'], { encoding: 'utf8' })
    expect(identity.trim()).toBe('Test Person <person@example.com>')
    expect(execFileSync('/usr/bin/git', ['-C', scratch.folder, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim()).toBe('Initialize Positronic instance')

    const calls = (await readFile(scratch.env['POSITRONIC_TEST_LOG']!, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { tool?: string; args?: string[]; home?: string })
    expect(calls.some(call => call.tool === 'codex' && call.args?.length === 0)).toBe(true)
    expect(calls.some(call => call.tool === 'claude' && call.args?.length === 0)).toBe(true)
    expect(calls.some(call => call.tool === 'herdr' && call.args?.includes('start'))).toBe(true)
    expect(calls.filter(call => call.tool).every(call => call.home === scratch.home)).toBe(true)
  } finally { await scratch.close() }
}, 300_000)
