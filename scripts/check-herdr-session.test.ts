import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const script = join(root, 'scripts/check-herdr-session.ts')

type LintResult = { code: number; stdout: string; stderr: string }

async function runHerdrSessionLint(scanRoot: string): Promise<LintResult> {
  try {
    const result = await execFileAsync(process.execPath, ['--import', 'tsx', script, scanRoot], { cwd: root, encoding: 'utf8', timeout: 20000 })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string }
    return { code: result.code ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
}

async function lintFixture(files: Record<string, string>): Promise<LintResult> {
  const directory = await mkdtemp(join(tmpdir(), 'positronic-herdr-lint-'))
  try {
    for (const [file, source] of Object.entries(files)) {
      await mkdir(dirname(join(directory, file)), { recursive: true })
      await writeFile(join(directory, file), source)
    }
    return await runHerdrSessionLint(directory)
  } finally { await rm(directory, { recursive: true, force: true }) }
}

const bypasses: Record<string, string> = {
  'an inline array': "run('herdr', ['agent', 'list'])\n",
  'a spread prefix': "const prefix = ['agent']; run('herdr', [...prefix, 'list'])\n",
  'an argument variable': "const args = ['agent', 'list']; run('herdr', args)\n",
  'another process call': "execFile(" + "'herdr', ['agent', 'list'])\n",
  'a program variable': 'const program = "herdr"; spawn(program, [\'agent\', \'list\'])\n',
  'a shell line': 'execSync(' + '`herdr agent list`)\n',
  'a shell template': 'execSync(' + '`herdr agent get ${name}`)\n',
}

describe('the herdr session lint', () => {
  it('fails a herdr call without a session when planted in source', async () => {
    const result = await lintFixture({
      'packages/example/src/missing-session.ts': "execFile(" + "'herdr', ['agent', 'list'])\n",
    })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('herdr call outside the session boundary')
    expect(result.stderr).toContain('packages/example/src/missing-session.ts:1')
  })

  for (const [name, source] of Object.entries(bypasses)) {
    it(`fails a herdr call outside the session boundary through ${name}`, async () => {
      const result = await lintFixture({ 'packages/example/src/bypass.ts': source })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('herdr call outside the session boundary')
      expect(result.stderr).toContain('packages/example/src/bypass.ts:1')
    })
  }

  it('passes the session boundary and calls made through it', async () => {
    const result = await lintFixture({
      'packages/runtime/src/herdr-session.ts': "const HERDR = 'herdr'\nexport const program = HERDR\n",
      'apps/cli/src/chat.ts': "runHerdr(run, herdrSession(config), 'agent', 'list')\nconst hint = `Attach: herdr session attach ${session}`\n// herdr is named in prose\n",
    })
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
  })

  it('passes the real source tree', async () => {
    const result = await runHerdrSessionLint(root)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Herdr session scan passed.')
  })
})
