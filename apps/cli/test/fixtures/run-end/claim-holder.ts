import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { claimRun } from '../../../../daemon/src/claim.js'

const [instance, run] = process.argv.slice(2)
if (instance === undefined || run === undefined) throw new Error('Expected instance and run')
await claimRun(machineLocks({ instance, root: defaultLocksRoot() }), instance, 'night', run)
process.stdout.write('ready\n')
// The test kills the process without releasing these claims.
setInterval(() => undefined, 1_000)
