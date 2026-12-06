import { expect, test } from 'vitest'
import { mcpNames } from '../src/mcp-names.js'

test('MCP names survive JSONC, URLs, escapes and nested secrets without copying their values', () => {
  const text = '{/* configuration */ "mcp": {"work": {"url": "https://server/", "token": "SECRET", "note": "a,}",}, // a trailing comma\n},}'
  expect(mcpNames(text, 'opencode.jsonc')).toEqual(['work'])
  expect(mcpNames('[mcp_servers."work.index"]\ncommand="recall"\n[mcp_servers."work.index".env]\nTOKEN="SECRET"\n', 'config.toml')).toEqual(['work.index'])
})
