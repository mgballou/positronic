import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

/** @typedef {(args: string[]) => string} Run */

/** @param {string} program @param {string} cwd @returns {Run} */
const runner = (program, cwd) => args => execFileSync(program, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()

/** @param {string} text */
const lines = text => text.split(/\r?\n/).filter(Boolean)

/** @param {string[]} tags @param {string} version */
export function nextCandidate(tags, version) {
  const prefix = `v${version}-rc.`
  const numbers = tags.filter(tag => tag.startsWith(prefix)).map(tag => tag.slice(prefix.length)).filter(label => /^(0|[1-9]\d*)$/.test(label)).map(Number)
  return `${prefix}${Math.max(0, ...numbers) + 1}`
}

/**
 * Tag a green main commit as the next release candidate. A commit that has a release tag keeps it. A
 * commit inside a later candidate gets none: its check ended last, and a higher number on older code
 * would send every instance back.
 * @param {{sha?: string, version?: string, attempts?: number, cwd?: string}} [options]
 * @returns {Promise<{tag: string | null, reason: 'tagged' | 'already tagged' | 'superseded'}>}
 */
export async function tagGreenCommit({ sha = process.env.GITHUB_SHA, version, attempts = 8, cwd = process.cwd() } = {}) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) throw new Error('GITHUB_SHA must name the green main commit')
  const workspaceVersion = version ?? JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
  if (typeof workspaceVersion !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(workspaceVersion)) throw new Error(`Not a stable workspace version: ${workspaceVersion}`)
  const git = runner('git', cwd)
  for (let attempt = 1; ; attempt++) {
    git(['fetch', '--quiet', '--tags', 'origin'])
    const existing = lines(git(['tag', '--points-at', sha, '--list', 'v*']))
    if (existing[0] !== undefined) return { tag: existing[0], reason: 'already tagged' }
    if (lines(git(['tag', '--contains', sha, '--list', 'v*-rc.*'])).length > 0) return { tag: null, reason: 'superseded' }
    const tag = nextCandidate(lines(git(['tag', '--list', `v${workspaceVersion}-rc.*`])), workspaceVersion)
    git(['tag', tag, sha])
    try {
      git(['push', '--quiet', 'origin', `refs/tags/${tag}`])
      return { tag, reason: 'tagged' }
    } catch (error) {
      // Another commit took the number first; look again.
      git(['tag', '-d', tag])
      if (attempt >= attempts) throw error
    }
  }
}

/**
 * Start release.yml on the tag, unless its release exists or a run for it has not finished. So a rerun
 * of the job publishes a tag whose dispatch failed, and leaves a tag pushed by hand to its own run.
 * @param {string} tag @param {{gh?: Run, attempts?: number, pause?: number}} [options]
 * @returns {Promise<'dispatched' | 'released' | 'running'>}
 */
export async function startRelease(tag, { gh = runner('gh', process.cwd()), attempts = 5, pause = 3000 } = {}) {
  const releases = JSON.parse(gh(['release', 'list', '--limit', '200', '--json', 'tagName']))
  if (releases.some((/** @type {{tagName: string}} */ release) => release.tagName === tag)) return 'released'
  const runs = JSON.parse(gh(['run', 'list', '--workflow', 'release.yml', '--branch', tag, '--json', 'status']))
  if (runs.some((/** @type {{status: string}} */ run) => run.status !== 'completed')) return 'running'
  for (let attempt = 1; ; attempt++) {
    try {
      gh(['workflow', 'run', 'release.yml', '--ref', tag])
      return 'dispatched'
    } catch (error) {
      // The API can take a moment to see a tag pushed a second ago.
      if (attempt >= attempts) throw error
      await delay(pause)
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { tag, reason } = await tagGreenCommit()
  console.log(tag === null ? 'A later release candidate already holds this commit; nothing to tag.' : `${tag}: ${reason}; release.yml: ${await startRelease(tag)}`)
}
