import type { Command } from './command.js'
import type { Env } from './control.js'

/** The provenance `scripts/build-release.mjs` writes into a release's package.json. */
export type BuildStamp = { readonly commit: string; readonly branch: string; readonly dirty: boolean; readonly tag: string | null }

/**
 * Doctor's verdict on how old a development build is: a refusal, warnings, or nothing,
 * each with the command that fixes it.
 */
export type BuildAge = { readonly refusal: string | null; readonly warnings: readonly string[]; readonly fix: string }

/** A scratch install builds from whatever branch is checked out and runs no night, so its build has no age to check. */
export const scratchInstall = (env: Env): boolean => Boolean(env['DEVELOPMENT_SKELETON']) || Boolean(env['POSITRONIC_TEST_INSTANCE'])

/**
 * The checkout a development build came from, named by `POSITRONIC_DEV_SOURCE`. Not a config key: the
 * shared config schema is strict, and a key it does not know makes the whole config invalid.
 */
export function devSource(env: Env): string | null {
  const named = env['POSITRONIC_DEV_SOURCE']
  return named !== undefined && named.trim() ? named : null
}

export const rebuildFix = (checkout: string): string =>
  `git -C ${checkout} switch main && git -C ${checkout} pull --ff-only && node ${checkout}/scripts/build-release.mjs && node ${checkout}/dist/package/bin/positronic.mjs upgrade --folder <folder> --apply`

const fetchFix = (checkout: string): string => `git -C ${checkout} fetch origin, then repeat positronic doctor`

function answers(run: Command, args: string[]): string | null {
  try { return run('git', args).trim() } catch { return null }
}

/**
 * Whether a clean stamped build is the main a night should run. A tagged release is a release and is not
 * judged here, nor is a scratch install. A development build must come from main, and when its checkout
 * is named, from the newest main that checkout last fetched: doctor never fetches.
 */
export function buildAge(stamp: BuildStamp, source: string | null, env: Env, run: Command): BuildAge {
  const none: BuildAge = { refusal: null, warnings: [], fix: '' }
  if (stamp.tag || scratchInstall(env)) return none
  const short = stamp.commit.slice(0, 12)
  const rebuild = rebuildFix(source ?? '<checkout>')
  const refuse = (refusal: string, fix = rebuild): BuildAge => ({ refusal, warnings: [], fix })
  if (stamp.branch !== 'main') return refuse(`development build from branch ${stamp.branch} at ${short}, not main: the night would run code no pull request has landed`)
  if (source === null) return { refusal: null, warnings: [`development build of main at ${short}; doctor cannot tell whether main has moved since without the checkout it was built from`], fix: 'export POSITRONIC_DEV_SOURCE=<checkout> to name it, then repeat positronic doctor' }
  const main = answers(run, ['-C', source, 'rev-parse', '--verify', '--quiet', 'origin/main^{commit}'])
  if (!main) return refuse(`${source} has no origin/main to compare the build with`, fetchFix(source))
  if (answers(run, ['-C', source, 'cat-file', '-e', `${stamp.commit}^{commit}`]) === null) return refuse(`development build of main at ${short} names a commit ${source} has never seen`, fetchFix(source))
  if (answers(run, ['-C', source, 'merge-base', '--is-ancestor', stamp.commit, main]) === null) return refuse(`development build of main at ${short} is not on origin/main in ${source}: the night would run code no pull request has landed`)
  const behind = Number(answers(run, ['-C', source, 'rev-list', '--count', `${stamp.commit}..${main}`]) ?? Number.NaN)
  if (!Number.isInteger(behind)) return refuse(`could not count how far ${short} is behind origin/main in ${source}`, fetchFix(source))
  if (behind > 0) return refuse(`development build of main at ${short} is ${behind} commit${behind === 1 ? '' : 's'} behind origin/main in ${source}: the night would run logic that main replaced`)
  return none
}
