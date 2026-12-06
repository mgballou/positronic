import { boot } from './main.js'
import { runSession } from './run-loop.js'

const args = process.argv.slice(2) as unknown as readonly ['--config', string, '--lane', string]
const result = await boot(args)
if ('kind' in result) {
  if (result.reason === 'live') {
    const laneName = args[args.indexOf('--lane') + 1]!
    await new Promise<void>((resolve) => {
      process.stdout.write(`Lane ${laneName} already runs as ${result.run} under pid ${result.pid}\n`, () => resolve())
    })
  }
  process.exit(0)
}

const abort = new AbortController()
process.once('SIGINT', () => abort.abort())
process.once('SIGTERM', () => abort.abort())
if (await runSession(result, { signal: abort.signal }) === 'failed') process.exitCode = 1
