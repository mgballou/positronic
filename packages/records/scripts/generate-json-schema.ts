import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { generatedSchemas } from '../src/json-schema.js'

const output = resolve(import.meta.dirname, '../json-schema/records.schema.json')
await mkdir(resolve(import.meta.dirname, '../json-schema'), { recursive: true })
await writeFile(output, `${JSON.stringify(generatedSchemas, null, 2)}\n`)
