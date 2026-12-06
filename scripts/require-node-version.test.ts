import { describe, expect, it } from 'vitest'

import { isSupportedNodeVersion } from './require-node-version.mjs'

describe('check Node engine gate', () => {
  it('accepts Node 24 through 26 and rejects older or newer majors', () => {
    expect(isSupportedNodeVersion('24.0.0')).toBe(true)
    expect(isSupportedNodeVersion('26.12.1')).toBe(true)
    expect(isSupportedNodeVersion('22.18.0')).toBe(false)
    expect(isSupportedNodeVersion('27.0.0')).toBe(false)
    expect(isSupportedNodeVersion('not-a-version')).toBe(false)
  })
})
