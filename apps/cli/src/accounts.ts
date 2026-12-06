import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readMetadata } from '@positronic/runtime'
import { HARNESSES } from './install-config.js'
import type { Harness, InstallConfig } from './install-config.js'

/** The account a config root resolves to, or why no recorded file says. */
export type Resolved = { kind: 'account'; id: string; file: string } | { kind: 'unknown'; why: string }

type Reader = { file: string; field: readonly string[] }

/**
 * Where each harness records which account its login belongs to, read from
 * files in the config root and nothing else (no keychain, no network, no login).
 *
 * - claude: `oauthAccount.accountUuid` in `<root>/.claude.json`. assistant-core
 *   names the file (`claudeConfigFile` in `packages/runtime/src/runner-trust.ts`:
 *   `$CLAUDE_CONFIG_DIR/.claude.json`) but never reads the account from it;
 *   the field is the one Claude Code writes at login.
 * - codex: `tokens.account_id` in `<root>/auth.json`. assistant-core never reads
 *   that file (`packages/runtime/src/codex-sessions.ts` says so), so the field
 *   comes from the file's recorded shape. Only this one field is read; the
 *   tokens beside it are not touched.
 */
const READERS: Partial<Record<Harness, Reader>> = {
  claude: { file: '.claude.json', field: ['oauthAccount', 'accountUuid'] },
  codex: { file: 'auth.json', field: ['tokens', 'account_id'] },
}

/** Harnesses that give no account a file can name, and why (`research/harnesses/*.md`, read 2026-10-05). */
export const UNKNOWN_ACCOUNT: Readonly<Record<Exclude<Harness, 'claude' | 'codex'>, string>> = {
  cursor: 'browser login; only `agent status` names the account',
  copilot: 'login sits in the OS keychain; config.json names no account',
  pi: 'auth.json holds keys or tokens with no account id',
  opencode: 'accounts live in its SQLite database, not a file',
  agy: 'Antigravity login is held by the installed runner, not a file Positronic reads',
}

const dig = (value: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((at, key) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined), value)

export async function readAccount(harness: Harness, root: string): Promise<Resolved> {
  const reader = READERS[harness]
  if (!reader) return { kind: 'unknown', why: UNKNOWN_ACCOUNT[harness as keyof typeof UNKNOWN_ACCOUNT] }
  const file = join(root, reader.file)
  let text: string | null
  try { text = await readMetadata([root], file) } catch { return { kind: 'unknown', why: `${reader.file} cannot be read` } }
  if (text === null) return { kind: 'unknown', why: `no ${reader.file} in the root` }
  let id: unknown
  try { id = dig(JSON.parse(text), reader.field) } catch { return { kind: 'unknown', why: `${reader.file} is not JSON` } }
  return typeof id === 'string' && id !== '' ? { kind: 'account', id, file } : { kind: 'unknown', why: `${reader.file} records no ${reader.field.join('.')}` }
}

type Claim = { lane: string; account?: string; harness: Harness; root: string; resolved: Resolved }
export type Check = (name: string, fix: string, fn: () => Promise<void>) => Promise<void>

const canonical = (root: string): Promise<string> => realpath(root).catch(() => resolve(root))
const named = (claim: Claim): string => `${claim.lane} (${claim.account})`

/** Lanes that declare different accounts yet land on one login (or, where no file names it, one root). */
async function collisions(claims: readonly Claim[]): Promise<string[]> {
  const groups = new Map<string, { claims: Claim[]; what: string }>()
  for (const claim of claims) {
    const [key, what] = claim.resolved.kind === 'account'
      ? [`${claim.harness}:account:${claim.resolved.id}`, `one ${claim.harness} account (${claim.resolved.file})`]
      : [`${claim.harness}:root:${await canonical(claim.root)}`, `one ${claim.harness} config root ${claim.root}`]
    const group = groups.get(key) ?? { claims: [], what }
    group.claims.push(claim)
    groups.set(key, group)
  }
  return [...groups.values()].filter(group => new Set(group.claims.map(claim => claim.account)).size > 1)
    .map(group => `lanes ${group.claims.map(named).join(' and ')} declare different accounts but resolve to ${group.what}`)
}

/** Lanes that declare one account yet resolve to different logins. */
function splits(claims: readonly Claim[]): string[] {
  const groups = new Map<string, Claim[]>()
  for (const claim of claims) {
    if (claim.resolved.kind !== 'account') continue
    const key = `${claim.harness}:${claim.account}`
    groups.set(key, [...groups.get(key) ?? [], claim])
  }
  return [...groups.values()].flatMap(group => {
    const ids = new Set(group.map(claim => claim.resolved.kind === 'account' ? claim.resolved.id : ''))
    return ids.size > 1 ? [`lanes ${group.map(claim => claim.lane).join(' and ')} declare one account (${group[0]!.account}) but resolve to ${ids.size} ${group[0]!.harness} accounts`] : []
  })
}

/**
 * Where lanes on one harness declare more than one account, every lane there
 * must name its account and resolve to a login a file names; otherwise doctor
 * cannot tell the accounts apart, and says so rather than passing.
 */
function unverified(claims: readonly Claim[]): string[] {
  return HARNESSES.flatMap(harness => {
    const here = claims.filter(claim => claim.harness === harness)
    if (new Set(here.flatMap(claim => claim.account ?? [])).size < 2) return []
    return here.flatMap(claim => claim.account === undefined
      ? [`${claim.lane} declares no account beside ${harness} lanes that do`]
      : claim.resolved.kind === 'unknown' ? [`cannot verify ${named(claim)} on ${harness}: ${claim.resolved.why}`] : [])
  })
}

/**
 * **Doctor's account check.** Reads the account each declared config root
 * resolves to. It fails when two lanes that declare different accounts resolve
 * to one, when lanes that declare one account resolve to different logins, and
 * when lanes on one harness declare different accounts that no file can tell
 * apart. An unknown account on a harness with only one declared account passes;
 * the green line names those harnesses.
 */
export async function checkAccounts(config: InstallConfig, check: Check): Promise<void> {
  const claims: Claim[] = []
  for (const lane of config.integrations ?? []) {
    for (const harness of HARNESSES) {
      const root = lane.configRoots?.[harness]
      if (root !== undefined) claims.push({ lane: lane.name, ...(lane.account === undefined ? {} : { account: lane.account }), harness, root, resolved: await readAccount(harness, root) })
    }
  }
  const declared = claims.filter(claim => claim.account !== undefined)
  const unknown = [...new Set(declared.filter(claim => claim.resolved.kind === 'unknown').map(claim => claim.harness))]
  const note = !declared.length ? ' (no lane declares an account)' : unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''
  await check(`accounts${note}`, 'give each lane its own login: one config root per account, then log in under that root', async () => {
    const problems = [...unverified(claims), ...splits(declared), ...await collisions(declared)]
    if (problems.length) throw new Error(problems.join('; '))
  })
}
