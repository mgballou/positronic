import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/** @param {string} cwd @param {string[]} args */
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** @param {string[]} tags @param {string} version */
export function nextCandidate(tags, version) {
  const prefix = `v${version}-rc.`
  const numbers = tags.map(tag => {
    const match = new RegExp(`^${prefix.replaceAll('.', '\\.')}(0|[1-9]\\d*)$`).exec(tag)
    return match ? Number(match[1]) : 0
  })
  return `${prefix}${Math.max(0, ...numbers) + 1}`
}

/** @param {{sha?: string, version?: string, attempts?: number, cwd?: string}} [options] */
export async function tagGreenCommit({ sha = process.env.GITHUB_SHA, version, attempts = 8, cwd = process.cwd() } = {}) {
  const targetSha = sha
  if (typeof targetSha !== 'string' || !/^[0-9a-f]{40}$/i.test(targetSha)) throw new Error('GITHUB_SHA must name the green main commit')
  const workspaceVersion = version ?? JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
  if (typeof workspaceVersion !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(workspaceVersion)) throw new Error(`Not a stable workspace version: ${workspaceVersion}`)
  for (let attempt = 0; attempt < attempts; attempt++) {
    git(cwd, 'fetch', '--tags', 'origin')
    const existing = git(cwd, 'tag', '--points-at', targetSha).split(/\r?\n/).filter(Boolean)
    if (existing.length) return { tag: existing[0], skipped: true }
    const tags = git(cwd, 'tag', '--list', `v${workspaceVersion}-rc.*`).split(/\r?\n/).filter(Boolean)
    const tag = nextCandidate(tags, workspaceVersion)
    git(cwd, 'tag', '-a', tag, targetSha, '-m', `Release ${tag}`)
    try {
      git(cwd, 'push', 'origin', `refs/tags/${tag}`)
      return { tag, skipped: false }
    } catch (error) {
      git(cwd, 'tag', '-d', tag)
      if (attempt + 1 === attempts) throw error
    }
  }
  throw new Error('Could not allocate a release candidate tag')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await tagGreenCommit()
  console.log(result.skipped ? `Commit already tagged: ${result.tag}` : `Tagged ${result.tag}`)
}
