import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { questions, writeConfig } from '../src/install-config.js'

const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const BRIEF = '# Fix the lock\n\n## Goal\n\nMake the lock hold.\n\n## Check\n\n```sh\npnpm check\n```\n'
const box = { root: '', folder: '', brief: '' }

beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-queue-propose-'))
  box.folder = join(box.root, 'instance')
  box.brief = join(box.root, 'brief.md')
  await Promise.all([mkdir(box.folder), mkdir(join(box.root, 'home'))])
  await writeFile(box.brief, BRIEF)
  const answers = ['nova', box.folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, join(box.root, 'home'))
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true }, { name: 'noon', at: '12:00', until: '14:00', on: false })
  await writeConfig(config)
})
afterEach(async () => { await rm(box.root, { recursive: true, force: true }) })

type Ran = { readonly code: number | null; readonly stdout: string; readonly stderr: string }
const run = (...args: string[]): Promise<Ran> => new Promise((done, fail) => {
  const child = spawn(process.execPath, ['--import', 'tsx', bin, ...args], {
    env: { ...process.env, HOME: join(box.root, 'home'), XDG_STATE_HOME: join(box.root, 'state') }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', (chunk) => { stdout += String(chunk) })
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  child.once('error', fail)
  child.once('close', (code) => done({ code, stdout, stderr }))
})
const propose = (lane: string, title = 'Fix the lock') =>
  run('queue', 'propose', '--folder', box.folder, '--lane', lane, '--title', title, '--brief-file', box.brief)
const queued = async (): Promise<string[]> =>
  (await readdir(join(box.folder, 'queue'), { recursive: true }).catch(() => [])).filter((name) => /\.(json|md)$/.test(name)).sort()

it('files a row the queue checker accepts, prints where, and files it once', async () => {
  const row = join(box.folder, 'queue', 'night', 'fix-the-lock.json')
  const brief = join(box.folder, 'queue', 'briefs', 'fix-the-lock.md')
  expect(await propose('night')).toEqual({
    code: 0, stderr: '', stdout: `Filed fix-the-lock in lane night\nRow: ${row}\nBrief: ${brief}\nStarts in: ${box.folder}\n`,
  })
  expect(await readFile(brief, 'utf8')).toBe(BRIEF)
  const again = await propose('noon')
  expect(again).toMatchObject({ code: 0, stdout: `Already filed: fix-the-lock\nRow: ${row}\nBrief: ${brief}\n` })
  await writeFile(box.brief, BRIEF.replace('hold', 'release'))
  const clash = await propose('noon')
  expect(clash).toMatchObject({ code: 1, stdout: '' })
  expect(clash.stderr).toContain('fix-the-lock is taken by another brief')
  expect(await queued()).toEqual(['briefs/fix-the-lock.md', 'night/fix-the-lock.json'])
  expect(await run('queue', 'check', row)).toMatchObject({ code: 0, stdout: 'Queue is valid.\n' })
})

it('files one row when two lanes are asked at once', async () => {
  const both = await Promise.all([propose('night'), propose('noon')])
  expect(both.map(({ code }) => code)).toEqual([0, 0])
  expect(both.filter(({ stdout }) => stdout.startsWith('Filed '))).toHaveLength(1)
  expect((await queued()).filter((name) => name.endsWith('.json'))).toHaveLength(1)
})

it('refuses a budget in the brief, an unknown or reserved lane, and a missing argument, and writes nothing', async () => {
  for (const lane of ['morning', 'briefs', 'archive']) {
    expect(await propose(lane)).toMatchObject({ code: 1, stderr: `queue propose: no lane ${lane} in this instance; its lanes: night, noon\n` })
  }
  await writeFile(box.brief, `${BRIEF}\nKeep to a budget of $5.\n`)
  const refused = await propose('night')
  expect(refused.code).toBe(1)
  expect(refused.stderr).toMatch(/brief failed check: .*budget/)
  expect(await run('queue', 'propose', '--folder', box.folder, '--lane', 'night')).toMatchObject({ code: 2 })
  expect(await queued()).toEqual([])
})

it('says when the lane is off, and names the command in the help', async () => {
  expect((await propose('noon')).stdout).toContain('Lane noon is off, so no run starts this row until it is on.')
  expect((await run('queue', '--help')).stdout.replace(/\s+/g, ' ')).toContain('queue propose --lane <lane> --title <words> --brief-file <file>')
})
