import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { briefCheck } from '../src/brief-check.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const fixture = (name: string) => join(root, 'packages/deciding/test/fixtures/self-check', name)
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('brief check self-check verdict', () => {
  it('prints the answered verdict and succeeds', async () => {
    const [brief, report] = await Promise.all([readFile(fixture('goal.md'), 'utf8'), readFile(fixture('answered.json'), 'utf8')])
    const dir = await mkdtemp(join(tmpdir(), 'positronic-self-check-'))
    tempDirs.push(dir)
    const briefPath = join(dir, 'brief.md')
    const reportPath = join(dir, 'self-check.json')
    await Promise.all([writeFile(briefPath, brief), writeFile(reportPath, report)])

    const result = await briefCheck(['--self-check', reportPath, briefPath])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Verdict: answered')
    expect(result.stdout).toContain('Check: pnpm test')
    expect(result.stdout).toContain('"checkOutput":"Tests passed."')
  })

  it('prints the missing verdict and fails when the report file is absent', async () => {
    const brief = await readFile(fixture('goal.md'), 'utf8')
    const dir = await mkdtemp(join(tmpdir(), 'positronic-self-check-'))
    tempDirs.push(dir)
    const briefPath = join(dir, 'brief.md')
    await writeFile(briefPath, brief)

    const result = await briefCheck(['--self-check', join(dir, 'self-check.json'), briefPath])

    expect(result.code).not.toBe(0)
    expect(result.stdout).toContain('Verdict: missing')
  })
})
