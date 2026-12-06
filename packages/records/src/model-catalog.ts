import { z } from 'zod'

export const ModelCatalogEntrySchema = z.strictObject({
  id: z.string().trim().min(1),
  family: z.string().trim().min(1),
  /** The release's own version, so a `family@version` pin maps to this ID. */
  version: z.string().trim().min(1).optional(),
  roles: z.array(z.string().trim().min(1)).min(1),
  blocked: z.boolean().optional(),
  source: z.string().trim().min(1),
})

export const ModelCatalogSchema = z.strictObject({
  version: z.literal(1),
  lane: z.string().trim().min(1),
  models: z.array(ModelCatalogEntrySchema),
}).superRefine((catalog, context) => {
  const seen = new Set<string>()
  catalog.models.forEach((model, index) => {
    if (model.version === undefined) return
    const key = `${model.family}@${model.version}`
    if (seen.has(key)) {
      context.addIssue({ code: 'custom', path: ['models', index, 'version'], message: `${key} is mapped twice` })
    }
    seen.add(key)
  })
})

export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>
export type ModelCatalog = z.infer<typeof ModelCatalogSchema>
