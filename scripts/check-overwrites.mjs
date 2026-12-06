// @ts-check
import { execFileSync } from 'node:child_process'

const maximumNetDeletion = 500
const commit = process.argv[2] ?? ''

if (!commit) {
  console.error('check-overwrites: usage: node scripts/check-overwrites.mjs <commit>')
  process.exit(2)
}

/** @param {...string} args */
function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

let parent
try {
  parent = git('rev-parse', `${commit}^`).trim()
} catch {
  // Root commits have no earlier record to overwrite.
  console.log('overwrite check passed: commit has no parent')
  process.exit(0)
}

const message = git('show', '-s', '--format=%B', commit)
const hasReason = /^Reason:\s*\S/m.test(message)
const changes = git('diff', '--no-renames', '--numstat', '-z', parent, commit)
const fields = changes.split('\0').filter(Boolean)
/** @type {Array<{ filePath: string; priorRecord: string; netDeletion: number }>} */
const overwrites = []

for (const field of fields) {
  const match = /^(\d+)\t(\d+)\t(.+)$/.exec(field)
  if (!match) continue // Binary files have '-' counts.

  const addedText = match[1]
  const deletedText = match[2]
  const filePath = match[3]
  if (addedText === undefined || deletedText === undefined || filePath === undefined) continue
  if (!filePath.split('/').includes('analysis') || !/\.md$/i.test(filePath)) continue

  const netDeletion = Number(deletedText) - Number(addedText)
  if (netDeletion <= maximumNetDeletion) continue

  const priorRecord = git('log', '-1', '--format=%H', parent, '--', filePath).trim() || parent
  overwrites.push({ filePath, priorRecord, netDeletion })
}

if (overwrites.length > 0 && !hasReason) {
  for (const overwrite of overwrites) {
    console.error(
      `check-overwrites: ${overwrite.filePath} would lose ${overwrite.netDeletion} net lines from prior record ${overwrite.priorRecord}; keep the evidence or add a non-empty "Reason:" line to the commit message.`,
    )
  }
  process.exit(1)
}

console.log(
  overwrites.length > 0
    ? `overwrite check passed: ${overwrites.length} large analysis deletion(s) accounted for by Reason:`
    : 'overwrite check passed: no analysis page lost more than 500 net lines',
)
