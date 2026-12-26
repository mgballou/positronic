import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { adopt } from '../src/adopt.js'
import { verifyRollbackInventory } from '../src/adoption-safety.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt', import.meta.url))
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
const exec = promisify(execFile)

const SECRET_NOTE = 'api_key=sk-live-SECRET-NOTE-0001\n'
const SECRET_TOKEN = 'ghp_SECRET_TOKEN_VALUE_0002\n'
const SECRET_OTHER = 'sk-live-SECRET-CHANGED-0003\n'
const secrets = [SECRET_NOTE.trim(), SECRET_TOKEN.trim(), SECRET_OTHER.trim(), 'SECRET']

const box = { work: '', instance: '', backup: '', home: '', state: '' }

/** Every regular file below a folder, by relative path, with the hash of its bytes. */
async function snapshot(root: string, prefix = ''): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) Object.assign(result, { [`${path}/`]: 'dir' }, await snapshot(root, path))
    else result[path] = createHash('sha256').update(await readFile(join(root, path))).digest('hex')
  }
  return result
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)
const options = () => ({ home: box.home, env: { XDG_STATE_HOME: box.state }, backup: box.backup })
const stateFolder = () => join(box.state, 'positronic', 'sample')

/** A production-shaped instance with a vault of secret-bearing notes, and a clean backup of it. */
async function capture(): Promise<void> {
  await cp(fixture, box.instance, { recursive: true })
  await mkdir(join(box.instance, 'vault', 'keys'), { recursive: true })
  await writeFile(join(box.instance, 'vault', 'note.md'), SECRET_NOTE)
  await writeFile(join(box.instance, 'vault', 'keys', 'token.txt'), SECRET_TOKEN)
  await cp(box.instance, box.backup, { recursive: true })
}

/** Run adoption against the mutated pair and prove it refused without touching either side. */
async function refused(): Promise<string> {
  const before = { instance: await snapshot(box.instance), backup: await snapshot(box.backup) }
  const failure = await adopt(box.instance, '1.2.3', options()).then(() => null, (thrown: unknown) => thrown as Error)

  expect(failure).toBeInstanceOf(Error)
  expect(await snapshot(box.instance)).toEqual(before.instance)
  expect(await snapshot(box.backup)).toEqual(before.backup)
  expect(await exists(join(box.instance, '.positronic-version'))).toBe(false)
  expect(await exists(join(box.state, 'positronic'))).toBe(false)
  expect(await readdir(box.home)).toEqual([])
  const message = failure?.message ?? ''
  for (const secret of secrets) expect(message).not.toContain(secret)
  return message
}

beforeEach(async () => {
  box.work = await mkdtemp(join(tmpdir(), 'positronic-adopt-backup-'))
  Object.assign(box, {
    instance: join(box.work, 'instance'),
    backup: join(box.work, 'backup'),
    home: join(box.work, 'home'),
    state: join(box.work, 'state'),
  })
  await mkdir(box.home)
  await capture()
})

afterEach(async () => {
  await rm(box.work, { recursive: true, force: true })
})

describe('adoption backup verifier: a complete snapshot', () => {
  it('adopts when source and backup match, and leaves the backup as it was', async () => {
    const backup = await snapshot(box.backup)

    const result = await adopt(box.instance, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(await snapshot(box.backup)).toEqual(backup)
  })
})

describe('adoption backup verifier: missing files', () => {
  it('names a vault file the backup lacks', async () => {
    await rm(join(box.backup, 'vault', 'keys', 'token.txt'))

    expect(await refused()).toBe('vault inventory/hash mismatch: keys/token.txt (missing from backup); fix: stop the old owner, take a fresh backup between runs, and run adoption again; nothing was changed')
  })

  it('names the vault when the backup has none', async () => {
    await rm(join(box.backup, 'vault'), { recursive: true })

    expect(await refused()).toContain('vault inventory/hash mismatch: vault (missing from backup)')
  })

  it('names the vault when the instance lost it after capture', async () => {
    await rm(join(box.instance, 'vault'), { recursive: true })

    expect(await refused()).toContain('vault inventory/hash mismatch: vault (missing from instance)')
  })

  it('names a vault file only the backup holds', async () => {
    await writeFile(join(box.backup, 'vault', 'stray.md'), SECRET_OTHER)

    expect(await refused()).toContain('stray.md (extra in backup)')
  })

  it('names the config when the backup lacks it', async () => {
    await rm(join(box.backup, 'positronic.config.json'))

    expect(await refused()).toContain('backup: positronic.config.json does not match the instance')
  })
})

describe('adoption backup verifier: changed hashes', () => {
  it('names a vault file whose bytes differ at the same size', async () => {
    await writeFile(join(box.backup, 'vault', 'keys', 'token.txt'), SECRET_TOKEN.replace('0002', '0009'))

    expect(await refused()).toContain('keys/token.txt (hash differs)')
  })

  it('names a vault file whose content differs entirely, without printing either side', async () => {
    await writeFile(join(box.backup, 'vault', 'note.md'), SECRET_OTHER)

    const message = await refused()

    expect(message).toContain('note.md (hash differs)')
    expect(message).not.toContain('api_key')
  })

  it('names the config when the backup holds different bytes', async () => {
    await appendFile(join(box.backup, 'positronic.config.json'), '\n')

    expect(await refused()).toContain('backup: positronic.config.json does not match the instance')
  })

  it('names a state file that differs from the source engine state already copied', async () => {
    await cp(join(box.instance, 'var'), stateFolder(), { recursive: true })
    await writeFile(join(stateFolder(), 'sentinels', 'late.json'), SECRET_OTHER)
    const before = { instance: await snapshot(box.instance), state: await snapshot(stateFolder()) }

    const failure = await adopt(box.instance, '1.2.3', options()).then(() => null, (thrown: unknown) => thrown as Error)

    expect(failure?.message).toContain('state inventory/hash mismatch: sentinels/late.json (extra in state folder)')
    for (const secret of secrets) expect(failure?.message).not.toContain(secret)
    expect(await snapshot(box.instance)).toEqual(before.instance)
    expect(await snapshot(stateFolder())).toEqual(before.state)
    expect(await exists(join(box.instance, '.positronic-version'))).toBe(false)
  })
})

describe('adoption backup verifier: runtime and repository items', () => {
  it('refuses changed runtime bytes before changing either side', async () => {
    await writeFile(join(box.backup, 'var', 'sentinels', 'sample-task.json'), SECRET_OTHER)

    expect(await refused()).toContain('sentinels/sample-task.json (hash differs)')
  })

  it.each([
    { item: 'var', path: 'var/sentinels/sample-task.json', reported: 'sentinels/sample-task.json' },
    { item: 'queue', path: 'queue.json', reported: 'queue.json' },
    { item: 'skills', path: 'skills/sample/SKILL.md', reported: 'sample/SKILL.md' },
  ])('refuses a missing $item item before changing either side', async ({ path, reported }) => {
    await rm(join(box.backup, path))

    expect(await refused()).toContain(`${reported} (missing from backup)`)
  })

  it('accepts differing generated cache files and reports the omitted source path', async () => {
    await mkdir(join(box.instance, 'var', 'cache'), { recursive: true })
    await mkdir(join(box.backup, 'var', 'cache'), { recursive: true })
    await writeFile(join(box.instance, 'var', 'cache', 'generated.json'), SECRET_NOTE)
    await writeFile(join(box.backup, 'var', 'cache', 'generated.json'), SECRET_OTHER)

    const result = await adopt(box.instance, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(result.backup.omitted).toContain('var/cache')
    expect(result.output).toContain('omitted 1 generated path: var/cache')
    for (const secret of secrets) expect(result.output).not.toContain(secret)
  })

  it('detects the source changing after the backup was read', async () => {
    const failure = verifyRollbackInventory(box.instance, box.backup, async () => {
      await writeFile(join(box.instance, 'var', 'sentinels', 'sample-task.json'), SECRET_OTHER)
    })

    await expect(failure).rejects.toThrow(/source changed while the backup was verified: var\/sentinels\/sample-task.json/)
  })
})

describe('adoption backup verifier: a source that changes while the backup is captured', () => {
  it('refuses a backup that holds a torn copy of a file', async () => {
    await truncate(join(box.backup, 'vault', 'note.md'), 8)

    expect(await refused()).toContain('note.md (hash differs)')
  })

  it('refuses a source that gained a file after capture', async () => {
    await writeFile(join(box.instance, 'vault', 'arrived-late.md'), SECRET_OTHER)

    expect(await refused()).toContain('arrived-late.md (missing from backup)')
  })

  it('refuses a source that appended to a file after capture', async () => {
    await appendFile(join(box.instance, 'vault', 'note.md'), SECRET_OTHER)

    expect(await refused()).toContain('note.md (hash differs)')
  })

  it('refuses an engine state file that changed after the state copy, then accepts a fresh capture', async () => {
    await cp(join(box.instance, 'var'), stateFolder(), { recursive: true })
    await writeFile(join(box.instance, 'var', 'sentinels', 'written-mid-capture.json'), '{}\n')

    const failure = await adopt(box.instance, '1.2.3', options()).then(() => null, (thrown: unknown) => thrown as Error)
    expect(failure?.message).toContain('var inventory/hash mismatch: sentinels/written-mid-capture.json (missing from backup)')

    // The operator's retry path: capture again between runs, clear the stale state copy, adopt.
    await rm(stateFolder(), { recursive: true })
    await rm(box.backup, { recursive: true })
    await cp(box.instance, box.backup, { recursive: true })
    expect((await adopt(box.instance, '1.2.3', options())).adopted).toBe(true)
  })
})

describe('positronic init --adopt refuses a mutated backup through the real CLI', () => {
  it('exits 1, names the file, prints no secret, and changes neither folder', async () => {
    await writeFile(join(box.backup, 'vault', 'keys', 'token.txt'), SECRET_OTHER)
    const before = { instance: await snapshot(box.instance), backup: await snapshot(box.backup) }
    const env = { ...process.env, HOME: box.home, XDG_STATE_HOME: box.state }

    const failed = await exec(tsx, [bin, 'init', '--adopt', box.instance, '--backup', box.backup], { env }).then(
      () => null,
      (thrown: unknown) => thrown as { code?: number; stdout?: string; stderr?: string },
    )

    expect(failed?.code).toBe(1)
    expect(failed?.stdout).toBe('')
    expect(failed?.stderr).toBe('Error: vault inventory/hash mismatch: keys/token.txt (hash differs); fix: stop the old owner, take a fresh backup between runs, and run adoption again; nothing was changed\n')
    expect(await snapshot(box.instance)).toEqual(before.instance)
    expect(await snapshot(box.backup)).toEqual(before.backup)
    expect(await exists(join(box.state, 'positronic'))).toBe(false)
    expect(await readdir(box.home)).toEqual([])
  })
})

describe('adoption backup verifier: a test or tool left its temp folder in var', () => {
  /** A temp folder holding a subfolder nobody can read, as a test that failed mid-run can leave one. */
  async function lockedTemp(root: string, note: string): Promise<string> {
    const locked = join(root, 'var', '.guard-tmp', 'install-Nhz8ya', 'first instance')
    await mkdir(locked, { recursive: true })
    await writeFile(join(locked, 'note.txt'), note)
    await chmod(locked, 0o000)
    return locked
  }
  const unlock: string[] = []
  afterEach(async () => { for (const path of unlock.splice(0)) await chmod(path, 0o755) })

  it('skips it in the proof and the state copy, and names it as omitted', async () => {
    unlock.push(await lockedTemp(box.instance, SECRET_NOTE), await lockedTemp(box.backup, SECRET_OTHER))

    const result = await adopt(box.instance, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(result.backup.omitted).toContain('var/.guard-tmp')
    expect(await exists(join(stateFolder(), 'sentinels', 'sample-task.json'))).toBe(true)
    expect(await exists(join(stateFolder(), '.guard-tmp'))).toBe(false)
    for (const secret of secrets) expect(result.output).not.toContain(secret)
  })

  it('keeps a run folder below var whose lane is named like a temp folder', async () => {
    for (const root of [box.instance, box.backup]) {
      await mkdir(join(root, 'var', 'runs', '2026-12-02-scratch-tmp'), { recursive: true })
      await writeFile(join(root, 'var', 'runs', '2026-12-02-scratch-tmp', 'log.jsonl'), '{"kind":"run.claimed"}\n')
    }

    const result = await adopt(box.instance, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(result.backup.omitted).not.toContain('var/runs/2026-12-02-scratch-tmp')
    expect(await readFile(join(stateFolder(), 'runs', '2026-12-02-scratch-tmp', 'log.jsonl'), 'utf8')).toBe('{"kind":"run.claimed"}\n')
  })

  // Root reads and writes past file modes, so nothing would be refused.
  it.skipIf(process.getuid?.() === 0)('refuses a folder it cannot read that is not a temp folder, naming it', async () => {
    const locked = join(box.instance, 'var', 'notes')
    await mkdir(locked, { recursive: true })
    await mkdir(join(box.backup, 'var', 'notes'), { recursive: true })
    await chmod(locked, 0o000)
    unlock.push(locked)

    await expect(adopt(box.instance, '1.2.3', options())).rejects.toThrow('inventory cannot read the folder notes (permission denied)')
  })
})

describe('adoption backup verifier: links, and a tool cache deeper in var', () => {
  it('skips a tsx cache that holds a pipe wherever a TMPDIR put it in var', async () => {
    for (const root of [box.instance, box.backup]) {
      await mkdir(join(root, 'var', 't', 'tsx-1000'), { recursive: true })
      await exec('mkfifo', [join(root, 'var', 't', 'tsx-1000', '1439394.pipe')])
    }

    const result = await adopt(box.instance, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(result.backup.omitted).toContain('var/t/tsx-1000')
    expect(await exists(join(stateFolder(), 't', 'tsx-1000'))).toBe(false)
  })

  it('compares a link by its target and copies it as written', async () => {
    for (const root of [box.instance, box.backup]) {
      await mkdir(join(root, 'var', 'links'), { recursive: true })
      await symlink('../sentinels/sample-task.json', join(root, 'var', 'links', 'current'))
    }

    const result = await adopt(box.instance, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(await readlink(join(stateFolder(), 'links', 'current'))).toBe('../sentinels/sample-task.json')
  })

  it('refuses a link whose target differs in the backup', async () => {
    await mkdir(join(box.instance, 'var', 'links'), { recursive: true })
    await mkdir(join(box.backup, 'var', 'links'), { recursive: true })
    await symlink('../sentinels/sample-task.json', join(box.instance, 'var', 'links', 'current'))
    // The same file by another path: a copy that kept links would not hold this one.
    await symlink('./../sentinels/sample-task.json', join(box.backup, 'var', 'links', 'current'))

    expect(await refused()).toContain('links/current (hash differs)')
  })
})
