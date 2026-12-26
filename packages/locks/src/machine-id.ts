/**
 * An id for the machine itself, which a host rename leaves alone.
 *
 * Linux keeps one in `/etc/machine-id`; macOS answers with its hardware UUID. Only a hash of it leaves this file,
 * since a lock folder can be shared between machines. `null` when the system has none to give, as in many
 * containers, and the caller goes by the hostname.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

import { readText } from '@positronic/runtime'

/** How this file asks the system. Tests hand in their own. */
export type MachineIdSource = {
  readonly platform: string
  readonly read: (path: string) => Promise<string | null>
  readonly run: (program: string, args: readonly string[]) => string
}

const system: MachineIdSource = {
  platform: process.platform,
  read: readText,
  run: (program, args) => execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000 }),
}

const matched = async (ask: () => string | null | Promise<string | null>, pattern: RegExp): Promise<string | null> => {
  try {
    return pattern.exec(await ask() ?? '')?.[1] ?? null
  } catch {
    return null
  }
}

export const readMachineId = async ({ platform, read, run }: MachineIdSource): Promise<string | null> => {
  // An image that has not booted yet holds an empty file or the word `uninitialized`.
  const linux = (path: string) => matched(() => read(path), /^(?!0{32})([0-9a-f]{32})\s*$/)
  const id = platform === 'linux' ? await linux('/etc/machine-id') ?? await linux('/var/lib/dbus/machine-id')
    : platform === 'darwin' ? await matched(() => run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']), /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/)
      : null
  return id === null ? null : createHash('sha256').update(`positronic-machine:${id}`).digest('hex').slice(0, 16)
}

let known: Promise<string | null> | undefined

/** This machine's id, read once in each process. */
export const machineId = (): Promise<string | null> => known ??= readMachineId(system)
