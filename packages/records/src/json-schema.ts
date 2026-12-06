import { z } from 'zod'
import { RecordSchemas } from './schema.js'

export const generatedSchemas = Object.fromEntries(
  Object.entries(RecordSchemas).map(([name, schema]) => [
    name,
    z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' }),
  ]),
)
