import { spawnSync } from 'node:child_process'
import { mkdir, readFile, readdir, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { questions, writeConfig } from '../src/install-config.js'
import { installFixture } from './install-fixture.js'

const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const writer = fileURLToPath(new URL('./fixtures/crash-record-write.ts', import.meta.url))
const old = new Date(Date.now() - 2 * 60 * 60 * 1000)

test('doctor clears drafts left by killed writers at every write boundary', async () => {
  const fixture = await installFixture()
  try {
    const state = join(fixture.root, 'state'), bin = join(fixture.root, 'bin')
    const waiting = join(state, 'positronic', 'nova', 'chat-reports', 'waiting')
    const locks = join(state, 'positronic', 'machine', 'locks', 'resources')
    await Promise.all([mkdir(waiting, { recursive: true }), mkdir(locks, { recursive: true }), mkdir(bin), mkdir(fixture.folder)])
    await writeConfig(await questions(fixture.ask(), fixture.home))
    await Promise.all(['herdr', 'gh', 'systemctl', 'launchctl'].map(name =>
      writeFile(join(bin, name), '#!/bin/sh\nprintf "{}\\n"\n', { mode: 0o755 })))
    const env = {
      PATH: `${bin}:${process.env['PATH'] ?? ''}`, HOME: fixture.home, XDG_STATE_HOME: state,
      XDG_CONFIG_HOME: join(fixture.root, 'config'), XDG_CACHE_HOME: join(fixture.root, 'cache'),
      XDG_DATA_HOME: join(fixture.root, 'data'), XDG_RUNTIME_DIR: join(fixture.root, 'runtime'),
      TMPDIR: fixture.root,
    }
    const young: string[] = []
    const records = new Map<string, string | null>()
    let deadWriter = 0
    const steps = ['opened', 'partial', 'written', 'synced', 'closed', 'published', 'folder-synced']
    for (const operation of ['replace', 'create'] as const) {
      for (const step of operation === 'create' ? [...steps, 'unlinked'] : steps) {
        const dir = operation === 'create' ? locks : waiting
        const record = join(dir, `${operation}-${step}.json`)
        if (operation === 'replace') await writeFile(record, '{"version":1}')
        const child = spawnSync(process.execPath, ['--import', 'tsx', writer, record, operation, step],
          { env, encoding: 'utf8', timeout: 8_000 })
        deadWriter = child.pid
        expect(child.signal, `${operation} ${step}: ${child.stderr}`).toBe('SIGKILL')
        const published = ['published', 'unlinked', 'folder-synced'].includes(step)
        const body = published ? '{"version":2}' : operation === 'replace' ? '{"version":1}' : null
        const read = () => readFile(record, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null
          throw error
        })
        expect(await read(), `${operation} ${step}`).toBe(body)
        records.set(record, body)
        const drafts = (await readdir(dir)).filter(name => name.includes(`.${child.pid}-`))
        expect(drafts).toHaveLength(!published || (operation === 'create' && step === 'published') ? 1 : 0)
        for (const name of drafts) {
          if (step === 'opened' && operation === 'replace') young.push(name)
          else await utimes(join(dir, name), old, old)
        }
      }
    }
    const keep = [...young, `.live.json.${process.pid}-abcdef123456.tmp`, '.wrong.0-abcdef123456.tmp',
      `.wrong.${deadWriter}-ABCDEF123456.tmp`, `.wrong.${deadWriter}-abcdef123456.tmp\n`]
    for (const name of keep.slice(young.length)) {
      const path = join(waiting, name)
      await writeFile(path, '{')
      await utimes(path, old, old)
    }
    // A linked directory and a linked file may point outside the state Positronic owns.
    const outside = join(fixture.root, 'outside')
    await mkdir(outside)
    const outsideDraft = join(outside, `.untouched.${deadWriter}-abcdef123456.tmp`)
    await writeFile(outsideDraft, 'outside')
    await utimes(outsideDraft, old, old)
    await symlink(outside, join(waiting, 'other-folder'), 'dir')
    const linkedDraft = `.symlink.${deadWriter}-abcdef123456.tmp`
    await symlink(outsideDraft, join(waiting, linkedDraft))
    keep.push('other-folder', linkedDraft)
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'doctor', '--folder', fixture.folder],
      { env, encoding: 'utf8', timeout: 12_000 })
    expect(result.error).toBeUndefined()
    expect(result.stdout).toContain('green config')
    expect((await readdir(waiting)).filter(name => !name.endsWith('.json')).sort()).toEqual(keep.sort())
    expect((await readdir(locks)).every(name => name.endsWith('.json'))).toBe(true)
    expect(await readFile(outsideDraft, 'utf8')).toBe('outside')
    expect(result.stdout).toContain('green record drafts: removed')
    for (const [path, body] of records) {
      if (body === null) await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      else expect(await readFile(path, 'utf8')).toBe(body)
    }
  } finally { await fixture.close() }
}, 60_000)
