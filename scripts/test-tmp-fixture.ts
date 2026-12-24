import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// A real Vitest subprocess with its own fixture project and our global setup.
export async function project(scratch: string, body: string): Promise<{ args: string[]; report: string; base: string }> {
  const root = join(scratch, 'project')
  const base = join(scratch, 'base')
  const report = join(scratch, 'report')
  await mkdir(root)
  const setup = join(dirname(fileURLToPath(import.meta.url)), 'test-tmp.ts')
  await writeFile(join(root, 'vitest.config.mjs'), `export default { test: { globals: true, include: ['*.test.ts'], testTimeout: 60000, globalSetup: [${JSON.stringify(setup)}] } }\n`)
  await writeFile(join(root, 'a.test.ts'), `
    import { mkdtempSync, writeFileSync } from 'node:fs'
    import { tmpdir } from 'node:os'
    import { join } from 'node:path'
    test('t', async () => {
      writeFileSync(${JSON.stringify(report)}, mkdtempSync(join(tmpdir(), 'x-')))
      ${body}
    })\n`)
  const vitest = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs')
  return { args: [vitest, 'run', '--root', root, '--config', join(root, 'vitest.config.mjs')], report, base }
}
