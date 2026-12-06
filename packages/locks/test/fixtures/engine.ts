/**
 * One engine for the two-process test: wait for the start time, then take
 * the repo lock `rounds` times, logging when each hold starts and ends.
 *
 * argv: root, repo, instance, log, rounds, startAt (epoch ms)
 */

import { appendFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

import { machineLocks } from '../../src/index.js'
import { isUptimeRefusal } from '../uptime-refusal.js'

const [root, repo, instance, log, rounds, startAt] = process.argv.slice(2)
if (root === undefined || repo === undefined || instance === undefined || log === undefined) {
  throw new Error('engine: root, repo, instance and log are required')
}

let locks
try {
  locks = machineLocks({ root, instance })
} catch (thrown: unknown) {
  if (isUptimeRefusal(thrown)) process.exit(77)
  throw thrown
}
await sleep(Math.max(0, Number(startAt) - Date.now()))

for (let round = 0; round < Number(rounds); round += 1) {
  const got = await locks.acquire({ kind: 'repo', repo }, { wait: 20_000, poll: 2 })
  if (got.kind !== 'held') throw new Error(`engine ${instance}: busy after the whole wait`)
  appendFileSync(log, `start ${instance}\n`)
  await sleep(30)
  appendFileSync(log, `end ${instance}\n`)
  await got.lock.release()
  await sleep(40)
}
