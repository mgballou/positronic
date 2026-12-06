/** Strip JSONC syntax while preserving strings, URLs and credential values. */
function jsonWithoutComments(text: string): string {
  let output = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (quoted && char === '\\') { output += char + (text[++i] ?? ''); continue }
    if (char === '"') { quoted = !quoted; output += char; continue }
    if (!quoted && char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      output += '\n'; continue
    }
    if (!quoted && char === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++; output += ' '; continue
    }
    output += char
  }
  return output
}

function jsonWithoutTrailingCommas(text: string): string {
  let output = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (quoted && char === '\\') { output += char + (text[++i] ?? ''); continue }
    if (char === '"') quoted = !quoted
    if (!quoted && char === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) continue
    output += char
  }
  return output
}

export function mcpNames(text: string, file: string): string[] {
  if (file.endsWith('.toml')) return [...text.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([\w-]+))\]/gm)].map(match => match[1] ?? match[2]!)
  const record = JSON.parse(jsonWithoutTrailingCommas(jsonWithoutComments(text))) as { mcpServers?: Record<string, unknown>; mcp?: Record<string, unknown> }
  return Object.keys(record.mcpServers ?? record.mcp ?? {})
}
