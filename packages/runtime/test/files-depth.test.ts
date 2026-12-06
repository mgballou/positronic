/** Behavior of the low-level file operations on disk. */

import * as fs from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createFile, readText, replaceFile } from '../src/files.js'
import { RecordUnreadable } from '../src/errors.js'
import { useRoot } from './helpers.js'

const faults = vi.hoisted(() => ({
  draftSync: undefined as unknown,
  link: undefined as unknown,
  readFile: undefined as unknown,
  rename: undefined as unknown,
}))

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (path: Parameters<typeof actual.open>[0], flags?: Parameters<typeof actual.open>[1]) => {
      const handle = await actual.open(path, flags)
      if (flags !== 'wx' || faults.draftSync === undefined) return handle
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'sync') return () => Promise.reject(faults.draftSync)
          const value = Reflect.get(target, property, target) as unknown
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
    link: (...args: Parameters<typeof actual.link>) =>
      faults.link === undefined ? actual.link(...args) : Promise.reject(faults.link),
    readFile: (...args: Parameters<typeof actual.readFile>) =>
      faults.readFile === undefined ? actual.readFile(...args) : Promise.reject(faults.readFile),
    rename: (...args: Parameters<typeof actual.rename>) =>
      faults.rename === undefined ? actual.rename(...args) : Promise.reject(faults.rename),
  }
})

const box = useRoot()

afterEach(() => {
  faults.draftSync = undefined
  faults.link = undefined
  faults.readFile = undefined
  faults.rename = undefined
})

describe('readText', () => {
  it('returns null only for a missing file and preserves empty or partial bytes', async () => {
    const empty = join(box.root, 'empty.txt')
    const partial = join(box.root, 'partial.txt')

    expect(await readText(join(box.root, 'missing.txt'))).toBeNull()
    await fs.writeFile(empty, '')
    await fs.writeFile(partial, '{"record":')

    expect(await readText(empty)).toBe('')
    expect(await readText(partial)).toBe('{"record":')
  })

  it('wraps a directory at the file path as RecordUnreadable', async () => {
    const path = join(box.root, 'directory')
    await fs.mkdir(path)

    await expect(readText(path)).rejects.toMatchObject({
      name: 'RecordUnreadable',
      path,
      code: 'EISDIR',
    })
  })

  it.each([
    ['a string', 'read failed', 'read failed'],
    ['null', null, 'null'],
    ['an object without a code', { message: 'read failed' }, '[object Object]'],
    ['a non-string code', Object.assign(new Error('read failed'), { code: 7 }), 'read failed'],
  ])('normalizes an unknown read error thrown as %s', async (_label, thrown, reason) => {
    const path = join(box.root, 'unknown-error.txt')
    faults.readFile = thrown

    await expect(readText(path)).rejects.toMatchObject({
      name: 'RecordUnreadable',
      path,
      reason,
      code: undefined,
    } satisfies Partial<RecordUnreadable>)
  })
})

describe('createFile', () => {
  it('creates only when absent and leaves the existing bytes alone', async () => {
    const path = join(box.root, 'created.txt')

    expect(await createFile(path, 'first body')).toBe(true)
    expect(await createFile(path, 'second body')).toBe(false)
    expect(await fs.readFile(path, 'utf8')).toBe('first body')
    expect(await fs.readdir(box.root)).toEqual(['created.txt'])
  })

  it('rethrows other link errors and removes its draft', async () => {
    const path = join(box.root, 'link-failure.txt')
    const failure = Object.assign(new Error('link failed'), { code: 'EIO' })
    faults.link = failure

    await expect(createFile(path, 'body')).rejects.toBe(failure)
    expect(await fs.readdir(box.root)).toEqual([])
  })
})

describe('replaceFile', () => {
  it('replaces an existing file with the complete new body', async () => {
    const path = join(box.root, 'replace.txt')
    await fs.writeFile(path, 'old body')

    await replaceFile(path, 'new complete body')

    expect(await fs.readFile(path, 'utf8')).toBe('new complete body')
    expect(await fs.readdir(box.root)).toEqual(['replace.txt'])
  })

  it('preserves the old file and removes the draft when rename fails', async () => {
    const path = join(box.root, 'rename-failure.txt')
    await fs.writeFile(path, 'old body')
    faults.rename = new Error('rename failed')

    await expect(replaceFile(path, 'new body')).rejects.toThrow('rename failed')
    expect(await fs.readFile(path, 'utf8')).toBe('old body')
    expect(await fs.readdir(box.root)).toEqual(['rename-failure.txt'])
  })

  it('removes a draft and rethrows when syncing the draft fails', async () => {
    const path = join(box.root, 'sync-failure.txt')
    const failure = new Error('draft sync failed')
    faults.draftSync = failure

    await expect(replaceFile(path, 'body')).rejects.toBe(failure)
    expect(await fs.readdir(box.root)).toEqual([])
  })
})
