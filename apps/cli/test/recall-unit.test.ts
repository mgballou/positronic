import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { expect, test } from 'vitest'
import { recallJobFiles } from '../src/recall-index.js'
import { jobUsesFolder } from '../src/scheduler-files.js'
import { jobVariable } from '../src/schedule-parse.js'

const instance = (root: string, folder: string) => ({
  name: 'nova', folder,
  recall: { memex: { root: join(root, 'memex'), claude: join(root, 'claude'), clis: [], exclude: [], embeddings: true, modelCache: join(root, 'models $HOME 100%'), schedule: { every: 'day' as const, hour: 18 } } },
})

function serviceFor(root: string, folder: string): [string, string] {
  const files = recallJobFiles(instance(root, folder), root, 'linux', process.execPath, join(root, 'positronic'))
  return Object.entries(files).find(([path]) => path.endsWith('.service'))!
}

test('the recall service names its folder the way the lane units do', () => {
  const [, service] = serviceFor('/tmp/home', '/tmp/an instance 100%')
  expect(service.split('\n')).toContain('WorkingDirectory=/tmp/an instance 100%%')
  expect(jobUsesFolder(service, '/tmp/an instance 100%')).toBe(true)
})

test('the recall service keeps a dollar sign in a variable as written', () => {
  const [path, service] = serviceFor('/tmp/home', '/tmp/nova')
  expect(jobVariable(path, service, 'FASTEMBED_CACHE_DIR')).toBe('/tmp/home/models $HOME 100%')
  expect(jobVariable(path, service, 'HF_HOME')).toBe('/tmp/home/models $HOME 100%')
})

/** Parses the file only: nothing is installed, loaded or started. */
function verify(root: string, unit: string): { status: number | null; output: string } {
  const result = spawnSync('systemd-analyze', ['--user', 'verify', unit], {
    encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: join(root, '.config'), XDG_RUNTIME_DIR: join(root, 'run') },
  })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

test('systemd accepts the generated recall service', async context => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-recall-unit-'))
  try {
    await mkdir(join(root, 'run'), { mode: 0o700 })
    const control = join(root, 'control.service')
    await writeFile(control, `[Service]\nType=oneshot\nExecStart=${process.execPath} --version\n`)
    // Skip where systemd-analyze is absent or cannot verify even a plain unit.
    if (verify(root, control).status !== 0) context.skip()

    const folder = join(root, 'an instance')
    await mkdir(folder)
    const [path, service] = serviceFor(root, folder)
    const unit = join(root, basename(path))
    await writeFile(unit, service)
    const result = verify(root, unit)
    expect(result.output).not.toContain(basename(path))
    expect(result.status).toBe(0)
  } finally { await rm(root, { recursive: true, force: true }) }
})
