import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { absPath, effectiveLaneUsage, instant } from '../../../packages/deciding/src/index.js'
import { LaneUsageLedger } from '../../../packages/store/src/index.js'
import { readAccount } from './accounts.js'
import type { Env } from './control.js'
import { stateDir } from './control.js'
import { readConfig } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import { readInstanceList } from './instance-list.js'

/** The folder one instance keeps its readings in; two instances never share one. */
export const spendRoot = (config: Pick<InstallConfig, 'name'>, home = homedir(), env: Env = process.env): string =>
  stateDir(config.name, env, home)

/** What one instance has recorded against one lane, per unit. */
export type LaneSpend = { readonly unit: string; readonly amount: number; readonly records: number }

const declared = (config: InstallConfig, lane: string): NonNullable<InstallConfig['integrations']>[number] => {
  const found = config.integrations?.find(candidate => candidate.name === lane)
  if (found === undefined) throw new Error(`Unknown integration lane ${lane} in instance ${config.name}; fix: name a lane from positronic.config.json integrations`)
  return found
}

/**
 * Append provider-reported spend to this instance's own lane record. `at` is
 * the provider's own timestamp, so a retry with the same source id and `at`
 * changes nothing; a different amount or time under a used id is refused.
 */
export async function recordLaneSpend(
  config: InstallConfig,
  entry: { readonly lane: string; readonly sourceEventId: string; readonly amount: number; readonly unit: string; readonly at: number },
  home = homedir(),
  env: Env = process.env,
): Promise<void> {
  declared(config, entry.lane)
  const ledger = await LaneUsageLedger.open(absPath(spendRoot(config, home, env)))
  await ledger.append({ lane: entry.lane, sourceEventId: entry.sourceEventId, at: instant(entry.at), amount: entry.amount, unit: entry.unit })
}

/**
 * What this instance has recorded for each declared lane, inside the lane
 * budget's active period when it has one. Corrections replace the amount they
 * correct, so one provider event counts once.
 */
export async function instanceLaneSpend(
  config: InstallConfig,
  now: number,
  home = homedir(),
  env: Env = process.env,
): Promise<ReadonlyMap<string, readonly LaneSpend[] | string>> {
  const lanes = config.integrations ?? []
  const spend = new Map<string, readonly LaneSpend[] | string>()
  const root = absPath(spendRoot(config, home, env))
  // Reading spend must not create folders: an instance that never recorded has none.
  if (lanes.length === 0 || !(await stat(join(root, 'readings', 'lane-usage')).then(folder => folder.isDirectory(), () => false))) return spend
  const ledger = await LaneUsageLedger.open(root)
  for (const lane of lanes) {
    try {
      const period = lane.budget === undefined ? undefined : {
        from: Math.max(lane.budget.period.startsAt, lane.budget.resetRule.previousResetAt),
        to: Math.min(lane.budget.period.endsAt, lane.budget.resetRule.nextResetAt),
      }
      const records = effectiveLaneUsage(await ledger.read(lane.name, instant(period?.from ?? 0), instant(period?.to ?? now + 1)))
      const byUnit = new Map<string, { amount: number; records: number }>()
      for (const record of records) {
        const total = byUnit.get(record.unit) ?? { amount: 0, records: 0 }
        byUnit.set(record.unit, { amount: total.amount + record.amount, records: total.records + 1 })
      }
      if (byUnit.size > 0) spend.set(lane.name, [...byUnit].map(([unit, total]) => ({ unit, ...total })))
    } catch (error) { spend.set(lane.name, `spend record unreadable: ${error instanceof Error ? error.message : String(error)}`) }
  }
  return spend
}

/** The text `positronic budgets` adds after a lane's line; empty when nothing is recorded. */
export const spendNote = (name: string, spend: readonly LaneSpend[] | string | undefined): string =>
  typeof spend === 'string'
    ? `  ${spend}`
    : spend === undefined || spend.length === 0
    ? ''
    : `  recorded by ${name}: ${spend.map(({ amount, unit, records }) => `${amount.toLocaleString('en-US')} ${unit} in ${records} record${records === 1 ? '' : 's'}`).join(', ')}`

const canonical = (root: string): Promise<string> => realpath(root).catch(() => resolve(root))

/** What names the provider account a lane spends: its login when a file names it, else its root, else its declared name. */
async function identity(lane: NonNullable<InstallConfig['integrations']>[number]): Promise<string | null> {
  const root = lane.configRoots?.[lane.harness]
  if (root !== undefined) {
    const account = await readAccount(lane.harness, root)
    return account.kind === 'account' ? `${lane.harness}:account:${account.id}` : `${lane.harness}:root:${await canonical(root)}`
  }
  return lane.account === undefined ? null : `${lane.harness}:name:${lane.account}`
}

/** A record exists when the lane's ledger file reads back with at least one valid line. */
const hasRecord = async (root: ReturnType<typeof absPath>, lane: string): Promise<boolean> => {
  try {
    await stat(LaneUsageLedger.pathFor(root, lane)) // doctor never creates the folder
    return (await (await LaneUsageLedger.open(root)).read(lane, instant(0), instant(Number.MAX_SAFE_INTEGER))).length > 0
  } catch { return false }
}

/**
 * Lanes this instance shares with another registered instance that still have
 * no spend record of their own. Doctor warns about each until a record exists,
 * because two instances reading one provider window cannot tell whose spend
 * the window shows.
 */
export async function lanesWithoutOwnSpend(
  config: InstallConfig,
  home = homedir(),
  env: Env = process.env,
): Promise<string[]> {
  const mine = config.integrations ?? []
  if (mine.length === 0) return []
  const peers: { name: string; lane: string; key: string }[] = []
  for (const peer of (await readInstanceList(home, env)).instances) {
    if (peer.name === config.name) continue
    const peerConfig = await readConfig(peer.folder).catch(() => undefined)
    for (const lane of peerConfig?.integrations ?? []) {
      const key = await identity(lane)
      if (key !== null) peers.push({ name: peer.name, lane: lane.name, key })
    }
  }
  const root = absPath(spendRoot(config, home, env))
  const problems: string[] = []
  for (const lane of mine) {
    const key = await identity(lane)
    const sharing = peers.filter(peer => peer.key === key)
    if (key === null || sharing.length === 0) continue
    const path = LaneUsageLedger.pathFor(root, lane.name)
    if (await hasRecord(root, lane.name)) continue
    problems.push(`lane ${lane.name} shares its provider account with ${sharing.map(peer => `${peer.name} (${peer.lane})`).join(' and ')}, and ${config.name} keeps no readable spend record for it at ${path}`)
  }
  return problems
}
