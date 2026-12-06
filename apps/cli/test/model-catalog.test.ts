import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { claudeCodeAdapter, instant } from '@positronic/deciding'
import { afterEach, expect, test } from 'vitest'

import { discoverIntegrationModels } from '../../../packages/deciding/src/integration-adapter.js'
import { installedRuntime } from '../src/installed-runtime.js'
import { discoverZaiModels, loadModelCatalog } from '../src/model-catalog.js'

let directory: string | undefined

afterEach(async () => {
  if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

async function catalogFile(contents: string): Promise<string> {
  directory = await mkdtemp(join(tmpdir(), 'positronic-model-catalog-'))
  const path = join(directory, 'catalog.json')
  await writeFile(path, contents)
  return path
}

test('model catalog loader reports a missing file', async () => {
  directory = await mkdtemp(join(tmpdir(), 'positronic-model-catalog-'))
  await expect(loadModelCatalog(join(directory, 'missing.json'), 'zai')).rejects.toThrow('Model catalog missing')
})

test('model catalog loader rejects malformed JSON', async () => {
  await expect(loadModelCatalog(await catalogFile('{'), 'zai')).rejects.toThrow('Malformed model catalog')
})

test('model catalog loads another family and retains its metadata', async () => {
  const model = {
    id: 'claude-opus-4-1',
    family: 'opus',
    version: '4.1',
    roles: ['opus'],
    blocked: true,
    source: 'release fixture',
  }
  const path = await catalogFile(JSON.stringify({ version: 1, lane: 'zai', models: [model] }))

  await expect(loadModelCatalog(path, 'zai')).resolves.toEqual({
    version: 1,
    lane: 'zai',
    models: [model],
  })
})

test('model catalog rejects an unknown model field', async () => {
  const path = await catalogFile(JSON.stringify({
    version: 1,
    lane: 'zai',
    models: [{ id: 'glm-new', family: 'glm', roles: ['opus'], source: 'catalog', surprise: true }],
  }))
  await expect(loadModelCatalog(path, 'zai')).rejects.toThrow('models.0')
})

test('model catalog loader rejects a catalog for another lane', async () => {
  const path = await catalogFile(JSON.stringify({ version: 1, lane: 'other', models: [] }))
  await expect(loadModelCatalog(path, 'zai')).rejects.toThrow('Model catalog lane mismatch')
})

test('Z.ai discovery offers exactly the release catalog models', async () => {
  const repoRoot = join(import.meta.dirname, '../../..')
  const catalog = await loadModelCatalog(join(repoRoot, 'catalogs', 'zai.json'), 'zai')
  const adapter = claudeCodeAdapter({
    configRoot: '/tmp/claude',
    launch: async () => ({ runner: 'recorded' }),
  })
  const ctx = { now: instant(Date.parse('2026-10-11T12:00:00.000Z')) }

  expect(adapter.discover).toBeUndefined()
  expect(await discoverZaiModels(adapter, ctx, repoRoot)).toEqual(
    catalog.models.map(({ id, roles, blocked }) => ({
      id,
      roles,
      ...(blocked === undefined ? {} : { blocked }),
    })),
  )
})

test('Z.ai discovery offers a new model added only to the catalog fixture', async () => {
  directory = await mkdtemp(join(tmpdir(), 'positronic-zai-discovery-'))
  const catalogDirectory = join(directory, 'catalogs')
  await mkdir(catalogDirectory, { recursive: true })
  const path = join(catalogDirectory, 'zai.json')
  const repoRoot = join(import.meta.dirname, '../../..')
  const catalog = await loadModelCatalog(join(repoRoot, 'catalogs', 'zai.json'), 'zai')
  const adapter = claudeCodeAdapter({
    configRoot: '/tmp/claude',
    launch: async () => ({ runner: 'recorded' }),
  })
  const ctx = { now: instant(Date.parse('2026-10-11T12:00:00.000Z')) }
  const addedModel = {
    id: 'glm-catalog-only',
    family: 'glm',
    roles: ['haiku'],
    source: 'fixture addition',
  }
  await writeFile(path, JSON.stringify({
    ...catalog,
    models: [...catalog.models, addedModel],
  }))
  expect(await discoverZaiModels(adapter, ctx, directory)).toEqual([
    ...catalog.models.map(({ id, roles, blocked }) => ({
      id,
      roles,
      ...(blocked === undefined ? {} : { blocked }),
    })),
    { id: 'glm-catalog-only', roles: ['haiku'] },
  ])
})

test('Z.ai discovery offers a model from a second family in the release catalog', async () => {
  directory = await mkdtemp(join(tmpdir(), 'positronic-second-family-'))
  const catalogDirectory = join(directory, 'catalogs')
  await mkdir(catalogDirectory, { recursive: true })
  const path = join(catalogDirectory, 'zai.json')
  const adapter = claudeCodeAdapter({
    configRoot: '/tmp/claude',
    launch: async () => ({ runner: 'recorded' }),
  })
  const ctx = { now: instant(Date.parse('2026-10-11T12:00:00.000Z')) }
  await writeFile(path, JSON.stringify({
    version: 1,
    lane: 'zai',
    models: [{
      id: 'claude-opus-4-1',
      family: 'opus',
      version: '4.1',
      roles: ['opus'],
      source: 'release fixture',
    }],
  }))

  expect(await discoverZaiModels(adapter, ctx, directory)).toEqual([
    { id: 'claude-opus-4-1', roles: ['opus'] },
  ])
})

test('Z.ai discovery leaves adapters with a list call unchanged', async () => {
  const listed = [{ id: 'provider-model', roles: ['task'] }]
  const adapter = {
    discover: async () => listed,
    start: async () => ({ runner: 'recorded' }),
    readiness: () => ({ kind: 'ready' as const }),
    usage: () => null,
  }
  const ctx = { now: instant(Date.parse('2026-10-11T12:00:00.000Z')) }

  expect(await discoverZaiModels(adapter, ctx, '/missing-release')).toBe(listed)
})

test('Z.ai configured declarations retain catalog additions, withdrawals, and blocks', async () => {
  directory = await mkdtemp(join(tmpdir(), 'positronic-zai-declarations-'))
  const catalogDirectory = join(directory, 'catalogs')
  await mkdir(catalogDirectory, { recursive: true })
  await writeFile(join(catalogDirectory, 'zai.json'), JSON.stringify({
    version: 1,
    lane: 'zai',
    models: [
      { id: 'glm-live', family: 'glm', roles: ['haiku'], source: 'release', blocked: false },
      { id: 'glm-added', family: 'glm', roles: ['opus'], source: 'release' },
      { id: 'glm-blocked', family: 'glm', roles: ['task'], source: 'release', blocked: true },
    ],
  }))
  const adapter = claudeCodeAdapter({
    configRoot: '/tmp/claude',
    launch: async () => ({ runner: 'recorded' }),
    models: [
      { id: 'glm-live', roles: ['opus'] },
      { id: 'glm-withdrawn', roles: ['haiku'] },
      { id: 'glm-blocked', roles: ['haiku'], blocked: false },
    ],
  })
  const ctx = { now: instant(Date.parse('2026-10-11T12:00:00.000Z')) }

  await expect(discoverZaiModels(adapter, ctx, directory)).resolves.toEqual([
    { id: 'glm-live', roles: ['haiku'], blocked: false },
    { id: 'glm-added', roles: ['opus'] },
    { id: 'glm-blocked', roles: ['task'], blocked: true },
  ])
})

test('Z.ai configured declarations do not hide an unavailable release catalog', async () => {
  const adapter = claudeCodeAdapter({
    configRoot: '/tmp/claude',
    launch: async () => ({ runner: 'recorded' }),
    models: [{ id: 'glm-declared', roles: ['haiku'] }],
  })
  const ctx = { now: instant(Date.parse('2026-10-11T12:00:00.000Z')) }

  await expect(discoverZaiModels(adapter, ctx, '/missing-release'))
    .rejects.toThrow('Model catalog missing')
})

test('model catalog loader rejects two entries that map the same family version', async () => {
  const path = await catalogFile(JSON.stringify({
    version: 1,
    lane: 'zai',
    models: [
      { id: 'glm-5.3', family: 'glm', version: '5.3', roles: ['opus'], source: 'catalog' },
      { id: 'glm-5.3-air', family: 'glm', version: '5.3', roles: ['sonnet'], source: 'catalog' },
    ],
  }))
  await expect(loadModelCatalog(path, 'zai')).rejects.toThrow('models.1.version')
})

test('installed runtime preserves the shipped Z.ai catalog bytes', async () => {
  directory = await mkdtemp(join(tmpdir(), 'positronic-installed-catalog-'))
  const packaged = join(directory, 'release')
  const repoRoot = join(import.meta.dirname, '../../..')
  const catalogBytes = await readFile(join(repoRoot, 'catalogs', 'zai.json'), 'utf8')
  for (const folder of ['bin', 'catalogs', 'engine', 'skeleton', 'skills']) {
    await mkdir(join(packaged, folder), { recursive: true })
  }
  await writeFile(join(packaged, 'package.json'), JSON.stringify({ version: '1.2.3' }))
  await writeFile(join(packaged, 'bin', 'positronic.mjs'), '#!/usr/bin/env node\n')
  await writeFile(join(packaged, 'catalogs', 'zai.json'), catalogBytes)
  const installed = await installedRuntime(packaged, join(directory, 'home'), 'catalog-test')

  await expect(readFile(join(dirname(dirname(installed)), 'catalogs', 'zai.json'), 'utf8'))
    .resolves.toBe(catalogBytes)
})

test('model discovery prefers adapter discovery and propagates rejection', async () => {
  const ctx = { now: instant(1) }
  const discovered = [{ id: 'provider-model', roles: ['task'] as const }]
  let catalogCalls = 0
  const adapter = {
    discover: async () => discovered,
    start: async () => ({ runner: 'recorded' }),
    readiness: () => ({ kind: 'ready' as const }),
    usage: () => null,
  }

  await expect(discoverIntegrationModels(adapter, ctx, async () => {
    catalogCalls += 1
    return []
  })).resolves.toBe(discovered)
  expect(catalogCalls).toBe(0)

  const failure = new Error('provider discovery failed')
  const failingAdapter = { ...adapter, discover: async () => { throw failure } }
  await expect(discoverIntegrationModels(failingAdapter, ctx, async () => []))
    .rejects.toBe(failure)
})

test('model catalog rejects version 2 and loads the shipped Z.ai catalog', async () => {
  const path = await catalogFile(JSON.stringify({ version: 2, lane: 'zai', models: [] }))
  await expect(loadModelCatalog(path, 'zai')).rejects.toThrow('Invalid model catalog')

  const repoRoot = join(import.meta.dirname, '../../..')
  const catalog = await loadModelCatalog(join(repoRoot, 'catalogs', 'zai.json'), 'zai')
  expect(catalog.lane).toBe('zai')
  expect(catalog.version).toBe(1)
  expect(catalog.models.length).toBeGreaterThan(0)
})
