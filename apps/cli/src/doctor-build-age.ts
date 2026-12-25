import { shellQuote } from './chat.js'
import type { Command } from './command.js'
import type { Env } from './control.js'

/** The provenance `scripts/build-release.mjs` writes into a release's package.json. */
export type BuildStamp = { readonly commit: string; readonly branch: string; readonly dirty: boolean; readonly tag: string | null }

/**
 * Doctor's verdict on how old a development build is: a refusal with the command that fixes it,
 * or nothing.
 */
export type BuildAge = { readonly refusal: string | null; readonly fix: string }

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

/** The commands that rebuild from `checkout`, quoted so they paste; with no checkout named, a placeholder to fill in. */
export const rebuildFix = (checkout: string | null, folder?: string): string => {
  const word = (path: string): string => checkout === null ? `<checkout>${path}` : shellQuote(`${checkout}${path}`)
  return `git -C ${word('')} switch main && git -C ${word('')} pull --ff-only && node ${word('/scripts/build-release.mjs')} && node ${word('/dist/package/bin/positronic.mjs')} upgrade --folder ${folder === undefined ? '<folder>' : shellQuote(folder)} --apply`
}

function answers(run: Command, args: string[]): string | null {
  try { return run('git', args).trim() } catch { return null }
}

/**
 * Whether a clean stamped build is the main a night should run. A tagged release is a release and is not
 * judged here, nor is a scratch install. A development build must come from the newest main its named
 * checkout last fetched: doctor never fetches. With no checkout named its age is unknown, so it is refused.
 */
export function buildAge(stamp: BuildStamp, source: string | null, env: Env, run: Command, doctor?: string, folder?: string): BuildAge {
  const none: BuildAge = { refusal: null, fix: '' }
  if (stamp.tag || scratchInstall(env)) return none
  const short = stamp.commit.slice(0, 12)
  const rebuild = rebuildFix(source, folder)
  const repeat = doctor === undefined ? 'rerun doctor from the configured release' : `run ${doctor} again`
  const fetchFix = (checkout: string): string => `git -C ${shellQuote(checkout)} fetch origin, then ${repeat}`
  const refuse = (refusal: string, fix = rebuild): BuildAge => ({ refusal, fix })
  if (stamp.branch !== 'main') return refuse(`development build from branch ${stamp.branch} at ${short}, not main: the night would run code no pull request has landed`)
  if (source === null) return refuse(`development build of main at ${short}: doctor cannot tell whether main has moved since without the checkout it was built from`, `export POSITRONIC_DEV_SOURCE=<checkout> to name it, then ${repeat}`)
  const main = answers(run, ['-C', source, 'rev-parse', '--verify', '--quiet', 'origin/main^{commit}'])
  if (!main) return refuse(`${source} has no origin/main to compare the build with`, fetchFix(source))
  if (answers(run, ['-C', source, 'cat-file', '-e', `${stamp.commit}^{commit}`]) === null) return refuse(`development build of main at ${short} names a commit ${source} has never seen`, fetchFix(source))
  if (answers(run, ['-C', source, 'merge-base', '--is-ancestor', stamp.commit, main]) === null) return refuse(`development build of main at ${short} is not on origin/main in ${source}: the night would run code no pull request has landed`)
  const behind = Number(answers(run, ['-C', source, 'rev-list', '--count', `${stamp.commit}..${main}`]) ?? Number.NaN)
  if (!Number.isInteger(behind)) return refuse(`could not count how far ${short} is behind origin/main in ${source}`, fetchFix(source))
  if (behind > 0) return refuse(`development build of main at ${short} is ${behind} commit${behind === 1 ? '' : 's'} behind origin/main in ${source}: the night would run logic that main replaced`)
  return none
}
