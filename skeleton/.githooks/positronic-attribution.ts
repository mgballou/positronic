import { readFileSync } from 'node:fs'

const provider = /\b(?:anthropic|claude|openai|chatgpt|codex|copilot|gemini|antigravity|cursor|opencode|windsurf|aider|ai)(?:\b|@)/i
const trailer = /^\s*(?:co-authored-by|authored-by|assisted-by|generated-by|ai-attribution)\s*:/i
const footer = /^(?:[^\w\s]+\s*)?(?:(?:generated|written|created|assisted)\s+(?:with|by|using)|powered by)\s+/i
const session = /^(?:(?:claude|codex|ai)[- ]session\s*:|(?:https?:\/\/)?(?:claude\.ai\/code\/session|chatgpt\.com\/codex\/tasks))/i

try {
  const message = readFileSync(process.argv[2] ?? '', 'utf8')
  for (const line of message.split(/\r?\n/)) {
    const text = line.trim()
    if (session.test(text) || ((trailer.test(text) || footer.test(text)) && provider.test(text))) {
      console.error('commit-msg: remove the attribution line and commit again.')
      process.exitCode = 1
      break
    }
  }
} catch {
  console.error('commit-msg: cannot read the commit message.')
  process.exitCode = 1
}
