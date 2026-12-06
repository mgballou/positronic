import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { generatedSchemas } from '../src/json-schema.js'

describe('generated JSON Schema', () => {
  it('is checked in and current', async () => {
    const path = fileURLToPath(new URL('../json-schema/records.schema.json', import.meta.url))
    const checkedIn = await readFile(path, 'utf8')
    expect(checkedIn).toBe(`${JSON.stringify(generatedSchemas, null, 2)}\n`)
    expect(generatedSchemas).toHaveProperty('config')
    expect(generatedSchemas).not.toHaveProperty('capabilities')
  })
})
