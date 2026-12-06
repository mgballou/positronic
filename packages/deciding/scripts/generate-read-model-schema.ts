import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { readModelJsonSchemas } from '../src/read-model-schema.js'

for (const [name, schema] of Object.entries(readModelJsonSchemas()))
  await writeFile(resolve(import.meta.dirname, '../src', name), `${JSON.stringify(schema, null, 2)}\n`)
