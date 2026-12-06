import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'

test('instance config has the engine contract shape after personalization', async () => {
  const config = JSON.parse(await readFile(new URL('../positronic.config.json', import.meta.url), 'utf8'))
  assert.equal(typeof config.name, 'string')
  assert.equal(typeof config.folder, 'string')
  assert.equal(typeof config.chat.harness, 'string')
  assert.ok(Array.isArray(config.tasks.harnesses))
  assert.ok(config.tasks.harnesses.length > 0)
  assert.ok(Array.isArray(config.lanes))
  assert.equal(typeof config.seeds.rate, 'number')
  assert.equal(typeof config.seeds.ceiling, 'number')
  assert.ok(Array.isArray(config.scope.repos) || typeof config.scope.repos === 'string')
  assert.equal(typeof config.scope.recall, 'string')
  assert.equal(typeof config.scope.vault, 'string')
})
