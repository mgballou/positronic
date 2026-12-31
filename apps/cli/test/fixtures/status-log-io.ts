import { promises as fs } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

let bytes = 0
const isLog = (path: unknown) => typeof path === 'string' && path.endsWith('/log.jsonl')

const readFile = fs.readFile
fs.readFile = (async (...args: Parameters<typeof readFile>) => {
  const result = await readFile(...args)
  if (isLog(args[0])) bytes += Buffer.byteLength(result)
  return result
}) as typeof readFile

const open = fs.open
fs.open = async (...args) => {
  const handle = await open(...args)
  if (isLog(args[0])) {
    const read = handle.read.bind(handle)
    handle.read = (async (...readArgs: unknown[]) => {
      const result = await Reflect.apply(read, handle, readArgs) as { bytesRead: number }
      bytes += result.bytesRead
      return result
    }) as typeof handle.read
  }
  return handle
}

syncBuiltinESMExports()
process.on('exit', () => process.stderr.write(`${bytes}\n`))
