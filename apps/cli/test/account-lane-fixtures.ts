import { resolve } from 'node:path'
import type { Harness } from '../src/install-config.js'

/** Recorded account roots used by doctor and conflict tests; no live login is read. */
export const accountFixtureRoot = (name: string): string => resolve('apps/cli/test/fixtures/accounts', name)

export type DeclaredAccountLane = {
  name: string
  harness: Harness
  account?: string
  configRoots: Partial<Record<Harness, string>>
}

export const accountLaneWithRoot = (name: string, harness: Harness, account: string, root: string): DeclaredAccountLane =>
  ({ name, harness, account, configRoots: { [harness]: root } })

export const accountLane = (name: string, harness: Harness, account: string, root: string): DeclaredAccountLane =>
  accountLaneWithRoot(name, harness, account, accountFixtureRoot(root))
