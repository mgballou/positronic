/**
 * Conflict row J: herdr session against herdr session. Every herdr call names
 * the instance's own session, and pane names hold the instance name (proposal
 * 007, row J). A call with no `--session` goes to the default
 * session, so none may be written. A lint for it is not built yet.
 */

import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { startChat } from '../../src/chat.js'
import { requestFirstWake } from '../../src/first-wake.js'
import { runnerReady } from '../../src/scheduler.js'
import { twoInstances } from './instances.js'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../src')

type Call = { program: string; args: string[] }

const recorder = (calls: Call[]) => (program: string, args: string[]): string => {
  calls.push({ program, args })
  if (args.includes('create')) return '{"result":{"root_pane":{"pane_id":"w1:p1"}}}'
  return '{"result":{"agents":[]}}'
}

describe('J: every herdr call names the instance session', () => {
  it('sends each instance only to its own session, from chat start to the first wake', async () => {
    const two = await twoInstances()
    try {
      const seen: Record<string, Call[]> = { nova: [], vega: [] }
      for (const config of [two.nova, two.vega]) {
        const run = recorder(seen[config.name]!)
        await startChat(config, run, async () => undefined)
        requestFirstWake(config, run)
        runnerReady(config, run)
      }

      for (const [name, calls] of Object.entries(seen)) {
        expect(calls.length).toBeGreaterThan(3)
        for (const { program, args } of calls) {
          expect(program).toBe('herdr')
          expect(args.slice(0, 2)).toEqual(['--session', name])
        }
      }
    } finally { await two.close() }
  })

  it('names the chat pane and its prompt target for the instance', async () => {
    const two = await twoInstances()
    try {
      const calls: Call[] = []
      await startChat(two.vega, recorder(calls), async () => undefined)
      requestFirstWake(two.vega, recorder(calls))

      expect(calls.find(({ args }) => args.includes('start'))?.args).toContain('vega')
      expect(calls.at(-1)?.args.slice(2, 5)).toEqual(['agent', 'prompt', 'vega'])
    } finally { await two.close() }
  })

  it('writes no herdr call in the CLI without a session', async () => {
    const calls = /(?:run|spawn)\(\s*'herdr',\s*\[\s*(?:'--session'|\.\.\.prefix)/g
    const any = /(?:run|spawn)\(\s*'herdr'/g
    for (const name of (await readdir(SRC)).filter((file) => file.endsWith('.ts'))) {
      const text = await readFile(join(SRC, name), 'utf8')
      expect(text.match(calls)?.length ?? 0, name).toBe(text.match(any)?.length ?? 0)
    }
  })
})
