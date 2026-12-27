import { describe, expect, it } from 'vitest'

import { readMachineId } from '../src/machine-id.js'
import type { MachineIdSource } from '../src/machine-id.js'

const missing = async (): Promise<null> => null
const refused = (): never => { throw new Error('EACCES') }
const from = (source: Partial<MachineIdSource>) => readMachineId({ platform: 'linux', read: missing, run: refused, ...source })
const ID = '0123456789abcdef0123456789abcdef'

describe('reading the id of the machine', () => {
  it('hashes the id Linux keeps, from either file, and tells two machines apart', async () => {
    const etc = await from({ read: async (path) => path === '/etc/machine-id' ? `${ID}\n` : null })
    const dbus = await from({ read: async (path) => path === '/etc/machine-id' ? '' : `${ID}\n` })
    expect(etc).toMatch(/^[0-9a-f]{16}$/)
    expect(ID).not.toContain(etc)
    expect(dbus).toBe(etc)
    expect(await from({ read: async () => [...ID].reverse().join('') })).not.toBe(etc)
  })

  it('hashes the hardware UUID macOS reports', async () => {
    const report = '  "IOPlatformUUID" = "01234567-89AB-CDEF-0123-456789ABCDEF"\n'
    expect(await from({ platform: 'darwin', run: () => report })).toMatch(/^[0-9a-f]{16}$/)
  })

  it.each([
    ['no file', missing], ['a file it may not read', refused], ['an empty file', async () => ''],
    ['an image not booted yet', async () => 'uninitialized\n'], ['a blank id', async () => '0'.repeat(32)],
  ])('has none for %s', async (_what, read) => {
    expect(await from({ read })).toBeNull()
  })

  it('has none when macOS gives no answer, or on another system', async () => {
    expect(await from({ platform: 'darwin' })).toBeNull()
    expect(await from({ platform: 'freebsd', read: async () => ID })).toBeNull()
  })
})
