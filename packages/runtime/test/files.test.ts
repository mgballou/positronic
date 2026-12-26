import { link, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { RecordUnreadable, createFile, fileAway, pickLogLines, readBytes } from '../src/index.js'
import { useRoot } from './helpers.js'

const box = useRoot()

describe('reading bytes', () => {
  it('reads a file whole without decoding it', async () => {
    const bytes = Buffer.from([0, 255, 10, 128, 13])
    await writeFile(join(box.root, 'blob'), bytes)

    expect((await readBytes(join(box.root, 'blob')))?.equals(bytes)).toBe(true)
  })

  it('reads a missing file as null and raises on a folder', async () => {
    await mkdir(join(box.root, 'folder'))

    expect(await readBytes(join(box.root, 'missing'))).toBeNull()
    await expect(readBytes(join(box.root, 'folder'))).rejects.toBeInstanceOf(RecordUnreadable)
  })
})

describe('picking lines from a log', () => {
  it('returns the complete lines that name a kind, once each and in log order', async () => {
    const path = join(box.root, 'log.jsonl')
    const [b, a, both] = ['{"kind":"b.seen","of":"caf\u00e9"}', '{ "kind": "a.seen" }', '{"kind":"a.seen","after":"b.seen"}']
    await writeFile(path, [b, '{"kind":"other"}', a, both, '{"kind":"a.seen.twice"}', '{"kind":"a.seen"}'].join('\n'))

    expect(await pickLogLines(path, ['a.seen', 'b.seen'])).toEqual([b, a, both])
    expect(await pickLogLines(path, ['c.seen'])).toEqual([])
    expect(await pickLogLines(join(box.root, 'missing'), ['a.seen'])).toBeNull()
  })
})

describe('creating a file from bytes', () => {
  it('writes the bytes as they are and never replaces a file that is there', async () => {
    const bytes = Buffer.from([0, 255, 10, 128, 13])
    const path = join(box.root, 'blob')

    expect(await createFile(path, bytes)).toBe(true)
    expect(await createFile(path, Buffer.from([1]))).toBe(false)
    expect((await readBytes(path))?.equals(bytes)).toBe(true)
  })
})

describe('filing a file away', () => {
  // An adopted instance's old engine filed a finished task's record as `archive/<task>.json`, then
  // `archive/<n>-<task>.json` when the task had run before.
  it('takes the first free name, and never replaces a file that is there', async () => {
    const done = join(box.root, 'done')
    const archive = join(done, 'archive')
    await mkdir(archive, { recursive: true })
    await writeFile(join(archive, 'alpha.json'), 'first run')
    await writeFile(join(archive, '1-alpha.json'), 'second run')
    await writeFile(join(done, 'alpha.json'), 'third run')

    expect(await fileAway(join(done, 'alpha.json'), archive)).toBe(join(archive, '2-alpha.json'))
    expect(await readdir(done)).toEqual(['archive'])
    expect(await readFile(join(archive, 'alpha.json'), 'utf8')).toBe('first run')
    expect(await readFile(join(archive, '2-alpha.json'), 'utf8')).toBe('third run')
  })

  it('makes the folder, and raises on a file that is missing', async () => {
    await writeFile(join(box.root, 'beta.json'), 'done')

    expect(await fileAway(join(box.root, 'beta.json'), join(box.root, 'new', 'archive'))).toBe(join(box.root, 'new', 'archive', 'beta.json'))
    await expect(fileAway(join(box.root, 'gone.json'), join(box.root, 'new', 'archive'))).rejects.toThrow()
  })

  it('finishes a filing a crash cut off after the link, and files nothing twice', async () => {
    const done = join(box.root, 'done')
    const archive = join(done, 'archive')
    await mkdir(archive, { recursive: true })
    await writeFile(join(archive, 'gamma.json'), 'an earlier run')
    await writeFile(join(done, 'gamma.json'), 'this run')
    // The crash: the record is linked under its archive name and still in the done folder.
    await link(join(done, 'gamma.json'), join(archive, '1-gamma.json'))

    expect(await fileAway(join(done, 'gamma.json'), archive)).toBe(join(archive, '1-gamma.json'))
    expect(await readdir(done)).toEqual(['archive'])
    expect((await readdir(archive)).sort()).toEqual(['1-gamma.json', 'gamma.json'])
    expect(await readFile(join(archive, '1-gamma.json'), 'utf8')).toBe('this run')
  })
})
