import { readFileSync, readdirSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src')

const sourceFiles = (dir: string): readonly string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : e.name.endsWith('.ts')
        ? [join(dir, e.name)]
        : [],
  )

const FILES = sourceFiles(SRC)
const BODIES = FILES.map((f) => ({ file: f, text: readFileSync(f, 'utf8') }))

const IMPORTED = /(?:^|\n)\s*(?:import|export)[\s\S]*?from\s+'([^']+)'/g

const importsIn = (text: string): readonly string[] =>
  [...text.matchAll(IMPORTED)].map((m) => m[1] ?? '')

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])

describe('the core has source to check', () => {
  it('found the source files', () => {
    expect(FILES.length).toBeGreaterThan(10)
  })
})

describe('no node built-in reaches the core', () => {
  it('imports none of them anywhere', () => {
    const offenders = BODIES.flatMap(({ file, text }) =>
      importsIn(text)
        .filter((spec) => BUILTINS.has(spec))
        .map((spec) => `${file}: ${spec}`),
    )
    expect(offenders).toEqual([])
  })
})

describe('the core imports only the shared records workspace package', () => {
  it('imports no other workspace package', () => {
    const offenders = BODIES.flatMap(({ file, text }) =>
      importsIn(text)
        .filter((spec) => spec.startsWith('@positronic/') && spec !== '@positronic/records')
        .map((spec) => `${file}: ${spec}`),
    )
    expect(offenders).toEqual([])
  })
})

describe('the core reads no clock and no random source', () => {
  it('never calls Date.now', () => {
    const offenders = BODIES.filter(({ text }) => /\bDate\s*\.\s*now\s*\(/.test(text))
    expect(offenders.map((o) => o.file)).toEqual([])
  })

  it('never constructs a Date with no argument', () => {
    const offenders = BODIES.filter(({ text }) => /\bnew\s+Date\s*\(\s*\)/.test(text))
    expect(offenders.map((o) => o.file)).toEqual([])
  })

  it('never calls Math.random', () => {
    const offenders = BODIES.filter(({ text }) => /\bMath\s*\.\s*random\s*\(/.test(text))
    expect(offenders.map((o) => o.file)).toEqual([])
  })

  it('never reads process', () => {
    const offenders = BODIES.filter(({ text }) => /\bprocess\s*\./.test(text))
    expect(offenders.map((o) => o.file)).toEqual([])
  })
})

describe('the core bundles for a browser', () => {
  it('builds with no node built-in in its dependency graph', async () => {
    const result = await build({
      entryPoints: [join(SRC, 'index.ts')],
      bundle: true,
      platform: 'browser',
      format: 'esm',
      write: false,
      logLevel: 'silent',
    })
    expect(result.errors).toEqual([])
  })

  it('produces a bundle', async () => {
    const result = await build({
      entryPoints: [join(SRC, 'index.ts')],
      bundle: true,
      platform: 'browser',
      format: 'esm',
      write: false,
      logLevel: 'silent',
    })
    expect(result.outputFiles[0]?.contents.length ?? 0).toBeGreaterThan(1000)
  })
})
