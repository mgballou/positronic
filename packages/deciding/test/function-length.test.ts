import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

describe('the deciding package function length boundary', () => {
  // Full-suite linting exceeded 3.5s under machine load; retain a bounded 30s allowance.
  it('keeps every source function within 80 lines', async () => {
    const eslint = new ESLint()
    const results = await eslint.lintFiles(['packages/deciding/src/**/*.ts'])
    const violations = results.flatMap((result) =>
      result.messages
        .filter((message) => message.ruleId === 'max-lines-per-function')
        .map((message) => `${result.filePath}:${String(message.line)} ${message.message}`),
    )

    expect(violations).toEqual([])
  }, 30_000)
})
