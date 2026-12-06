import { describe, expect, it } from 'vitest'

import { mayAsk } from '../src/ask-policy.js'
import { InvalidIdentifier } from '../src/errors.js'
import { instanceId } from '../src/primitives.js'

describe('client record ask policy', () => {
  it('allows a client to ask for a record tagged for that client', () => {
    expect(
      mayAsk(
        { id: instanceId('client-instance'), clientTag: 'acme' },
        { id: instanceId('business-instance'), asksFrom: [instanceId('client-instance')] },
        { record: { clientTag: 'acme' } },
      ),
    ).toEqual({ allowed: true })
  })

  it('refuses a record tagged for another client', () => {
    expect(
      mayAsk(
        { id: instanceId('client-instance'), clientTag: 'acme' },
        { id: instanceId('business-instance'), asksFrom: [instanceId('client-instance')] },
        { record: { clientTag: 'globex' } },
      ),
    ).toEqual({ allowed: false, rule: 'client-tag' })
  })

  it('refuses an untagged record to a client', () => {
    expect(
      mayAsk(
        { id: instanceId('client-instance'), clientTag: 'acme' },
        { id: instanceId('business-instance'), asksFrom: [instanceId('client-instance')] },
        { record: {} },
      ),
    ).toEqual({ allowed: false, rule: 'client-tag' })
  })

  it('allows the first instance to ask a client instance for that client’s record', () => {
    expect(
      mayAsk(
        { id: instanceId('first-instance') },
        { id: instanceId('client-instance'), clientTag: 'acme', asksFrom: [instanceId('first-instance')] },
        { record: { clientTag: 'acme' } },
      ),
    ).toEqual({ allowed: true })
  })

  it('refuses an asker not named by the target’s asks.from rule', () => {
    expect(
      mayAsk(
        { id: instanceId('unlisted-instance'), clientTag: 'acme' },
        { id: instanceId('business-instance'), asksFrom: [instanceId('other-instance')] },
        { record: { clientTag: 'acme' } },
      ),
    ).toEqual({ allowed: false, rule: 'asks.from' })
  })

  it('allows an explicitly shared record to a client', () => {
    expect(
      mayAsk(
        { id: instanceId('client-instance'), clientTag: 'acme' },
        { id: instanceId('business-instance'), asksFrom: [instanceId('client-instance')] },
        { record: { shared: true } },
      ),
    ).toEqual({ allowed: true })
  })

  it('refuses a differently spelled tag rather than merging client identities', () => {
    // Tags are opaque identifiers; exact matching fails closed on aliases.
    expect(
      mayAsk(
        { id: instanceId('client-instance'), clientTag: 'acme' },
        { id: instanceId('business-instance'), asksFrom: [instanceId('client-instance')] },
        { record: { clientTag: 'ACME' } },
      ),
    ).toEqual({ allowed: false, rule: 'client-tag' })
  })

  it('takes branded instance ids, so a raw string cannot stand in for an instance', () => {
    expect(
      mayAsk(
        // @ts-expect-error a raw string is not an InstanceId
        { id: 'client-instance' },
        { id: instanceId('business-instance'), asksFrom: [instanceId('client-instance')] },
        { record: { shared: true } },
      ),
    ).toEqual({ allowed: true })
    expect(() => instanceId('')).toThrow(InvalidIdentifier)
    expect(() => instanceId(' client-instance')).toThrow(InvalidIdentifier)
  })
})
