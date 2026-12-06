import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

import { instant, resolveCatalogModelSelection } from '@positronic/deciding'
import { ModelCatalogSchema } from '@positronic/records'

const at = instant(100)
const source = { identity: 'release-catalog-test', readAt: at }

describe('family names resolved through a release catalog', () => {
  it('resolves opus on each catalog lane that offers it without family configuration', () => {
    const lanes = [
      {
        lane: { name: 'zai', source, modelFamilies: [], route: 'catalog' as const },
        catalog: {
          version: 1 as const,
          lane: 'zai',
          models: [
            { id: 'glm-5.3', family: 'glm' as const, roles: ['opus', 'sonnet'], source: 'release' },
          ],
        },
        resolvedModel: 'glm-5.3',
      },
      {
        lane: { name: 'second-zai', source, modelFamilies: [], route: 'catalog' as const },
        catalog: {
          version: 1 as const,
          lane: 'second-zai',
          models: [
            { id: 'glm-opus-4.1', family: 'glm' as const, roles: ['opus'], source: 'release' },
          ],
        },
        resolvedModel: 'glm-opus-4.1',
      },
    ]

    for (const { lane, catalog, resolvedModel } of lanes) {
      expect(resolveCatalogModelSelection('opus', lane, catalog, at)).toMatchObject({
        kind: 'resolved',
        record: {
          selection: { kind: 'family', family: 'opus' },
          lane: lane.name,
          resolvedModel,
          route: 'catalog',
          at,
        },
      })
    }
  })

  it('stops a family missing from the lane catalog and names the lane and family', () => {
    const result = resolveCatalogModelSelection(
      'opus',
      { name: 'zai', source, modelFamilies: [], route: 'catalog' },
      { version: 1, lane: 'zai', models: [] },
      at,
    )

    expect(result).toEqual({
      kind: 'stop',
      message: expect.stringContaining('opus'),
    })
    expect(result).toMatchObject({ message: expect.stringContaining('zai') })
  })

  it('uses an exact pinned catalog model even when the family role selects another model', () => {
    const lane = { name: 'zai', source, modelFamilies: [], route: 'catalog' as const }
    const catalog = {
      version: 1 as const,
      lane: 'zai',
      models: [
        { id: 'glm-5.3', family: 'glm' as const, roles: ['opus'], source: 'release' },
        { id: 'glm-5.2', family: 'glm' as const, roles: ['opus'], source: 'release' },
      ],
    }

    expect(resolveCatalogModelSelection('glm-5.2', lane, catalog, at)).toMatchObject({
      kind: 'resolved',
      record: {
        selection: { kind: 'pin', value: 'glm-5.2', modelId: 'glm-5.2' },
        resolvedModel: 'glm-5.2',
        route: 'catalog',
      },
    })
  })
})

describe('pins against a later release catalog', () => {
  it('stops an exact pin that a later release removed from the catalog', () => {
    const lane = { name: 'zai', source, modelFamilies: [], route: 'catalog' as const }
    const next = {
      version: 1 as const,
      lane: 'zai',
      models: [{ id: 'glm-5.4', family: 'glm' as const, roles: ['opus'], source: 'release' }],
    }

    expect(resolveCatalogModelSelection('glm-5.3', lane, next, at)).toEqual({
      kind: 'stop',
      message: 'Model pin glm-5.3 is not offered in the release catalog for lane zai.',
    })
  })
})

describe('family-version pins mapped by the release catalog', () => {
  const lane = { name: 'zai', source, modelFamilies: [], route: 'catalog' as const }
  const catalog = {
    version: 1 as const,
    lane: 'zai',
    models: [
      { id: 'glm-5.3', family: 'glm' as const, version: '5.3', roles: ['opus'], source: 'release' },
      { id: 'glm-5.2', family: 'glm' as const, version: '5.2', roles: ['opus'], blocked: true, source: 'release' },
    ],
  }

  it('resolves an offered version pin to the ID the catalog maps it to', () => {
    expect(resolveCatalogModelSelection('glm@5.3', lane, catalog, at)).toMatchObject({
      kind: 'resolved',
      record: {
        selection: { kind: 'pin', value: 'glm@5.3', family: 'glm', version: '5.3' },
        resolvedModel: 'glm-5.3',
        route: 'catalog',
      },
    })
  })

  it('stops a version pin the catalog does not map', () => {
    expect(resolveCatalogModelSelection('glm@5.1', lane, catalog, at)).toEqual({
      kind: 'stop',
      message: 'Model pin glm@5.1 is not offered in the release catalog for lane zai.',
    })
  })

  it('stops a version pin whose catalog entry is blocked', () => {
    expect(resolveCatalogModelSelection('glm@5.2', lane, catalog, at)).toEqual({
      kind: 'stop',
      message: 'Model pin glm@5.2 is not offered in the release catalog for lane zai.',
    })
  })
})

describe('the shipped zai catalog', () => {
  it('resolves families and pins once parsed by the canonical schema', async () => {
    const path = new URL('../../../catalogs/zai.json', import.meta.url)
    const catalog = ModelCatalogSchema.parse(JSON.parse(await readFile(path, 'utf8')))
    const lane = { name: 'zai', source, modelFamilies: [], route: 'catalog' as const }
    const resolved = (value: string) => {
      const result = resolveCatalogModelSelection(value, lane, catalog, at)
      return result.kind === 'resolved' ? result.record.resolvedModel : result.message
    }

    expect(['opus', 'sonnet', 'haiku', 'glm-5.3', 'glm@5.3'].map(resolved)).toEqual([
      'glm-5.3',
      'glm-5.3',
      'glm-5.3-flash',
      'glm-5.3',
      'glm-5.3',
    ])
  })
})
