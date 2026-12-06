import { dirname, join } from 'node:path'
import {
  discoverIntegrationModels,
  type ArmInstant,
  type IntegrationAdapter,
  type ModelCapability,
} from '@positronic/deciding'
import { ModelCatalogSchema, type ModelCatalog } from '@positronic/records'
import { readMetadata } from '@positronic/runtime'
import { releaseRoot } from './install-release.js'

/** Load and validate one release-shipped catalog. I/O errors retain their path. */
export async function loadModelCatalog(path: string, lane: string): Promise<ModelCatalog> {
  const contents = await readMetadata([dirname(path)], path)
  if (contents === null) throw new Error(`Model catalog missing: ${path}`)
  let value: unknown
  try {
    value = JSON.parse(contents)
  } catch {
    throw new Error(`Malformed model catalog: ${path}`)
  }
  const result = ModelCatalogSchema.safeParse(value)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => issue.path.join('.') || 'catalog').join(', ')
    throw new Error(`Invalid model catalog: ${path}: ${issues}`)
  }
  if (result.data.lane !== lane) {
    throw new Error(`Model catalog lane mismatch: expected ${lane}, got ${result.data.lane}`)
  }
  return result.data
}

/** Resolve the Claude Code adapter's Z.ai lane from its release catalog. */
export async function discoverZaiModels(
  adapter: IntegrationAdapter,
  ctx: { readonly now: ArmInstant },
  packaged = releaseRoot(),
): Promise<readonly ModelCapability[]> {
  return discoverIntegrationModels(adapter, ctx, async () => {
    const catalog = await loadModelCatalog(join(packaged, 'catalogs', 'zai.json'), 'zai')
    return catalog.models.map(({ id, roles, blocked }) => ({
      id,
      roles,
      ...(blocked === undefined ? {} : { blocked }),
    }))
  })
}
