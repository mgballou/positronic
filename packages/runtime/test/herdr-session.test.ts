import { describe, expect, it } from 'vitest'

import { herdrArgs, herdrCall, herdrSession, herdrVersionCall, runHerdr } from '../src/herdr-session.js'

describe('herdr sessions', () => {
  it('builds calls for two instance configs without crossing sessions', () => {
    const firstConfig = { name: 'first', session: 'first-session' }
    const secondConfig = { name: 'second', session: 'second-session' }
    const first = herdrSession(firstConfig)
    const second = herdrSession(secondConfig)

    expect(herdrArgs(first, 'agent', 'list')).toEqual([
      '--session', 'first-session', 'agent', 'list',
    ])
    expect(herdrArgs(second, 'agent', 'list')).toEqual([
      '--session', 'second-session', 'agent', 'list',
    ])
    expect(herdrArgs(first, 'agent', 'list')).not.toContain('second-session')
    expect(herdrArgs(second, 'agent', 'list')).not.toContain('first-session')
  })

  it('requires a branded session for herdr arguments', () => {
    // @ts-expect-error A raw session string is not made from an instance config.
    expect(() => herdrArgs('first-session', 'agent', 'list')).not.toThrow()
  })

  it('refuses a session that would leave herdr on its default session', () => {
    for (const session of ['', ' ', '--session', '-x', 'Upper', 'a b', 'x'.repeat(33)]) {
      expect(() => herdrSession({ session }), JSON.stringify(session)).toThrow('Invalid herdr session')
    }
    expect(() => herdrSession({ session: undefined as unknown as string })).toThrow('Invalid herdr session')
    // A cast cannot skip the check either.
    expect(() => herdrCall('' as ReturnType<typeof herdrSession>, 'agent', 'list')).toThrow('Invalid herdr session')
  })

  it('runs every call through the named session', () => {
    const calls: [string, string[]][] = []
    const run = (program: string, args: string[]): string => { calls.push([program, args]); return 'ok' }
    const session = herdrSession({ session: 'first' })

    expect(herdrCall(session, 'server')).toEqual({ program: 'herdr', args: ['--session', 'first', 'server'] })
    expect(runHerdr(run, session, 'agent', 'get', 'first')).toBe('ok')
    expect(calls).toEqual([
      ['herdr', ['--session', 'first', 'agent', 'get', 'first']],
    ])
    expect(herdrVersionCall()).toEqual({ program: 'herdr', args: ['--version'] })
  })
})
