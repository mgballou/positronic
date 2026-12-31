import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'

const [record, operation, step] = process.argv.slice(2) as [string, 'replace' | 'create', string]
const die = () => process.kill(process.pid, 'SIGKILL')
const open = fs.open
fs.open = async (...args: Parameters<typeof open>) => {
  const handle = await open(...args)
  if (args[1] === 'wx') {
    if (step === 'opened') die()
    const write = handle.writeFile.bind(handle)
    handle.writeFile = async (body, options) => {
      if (step === 'partial') {
        await write('{')
        die()
      }
      await write(body, options)
      if (step === 'written') die()
    }
    const sync = handle.sync.bind(handle)
    handle.sync = async () => {
      await sync()
      if (step === 'synced') die()
    }
    const close = handle.close.bind(handle)
    handle.close = async () => {
      await close()
      if (step === 'closed') die()
    }
  } else {
    const sync = handle.sync.bind(handle)
    handle.sync = async () => {
      await sync()
      if (step === 'folder-synced') die()
    }
  }
  return handle
}
for (const method of ['rename', 'link'] as const) {
  const call = fs[method]
  fs[method] = async (source, target) => {
    await call(source, target)
    if (step === 'published') die()
  }
}
const rm = fs.rm
fs.rm = async (...args: Parameters<typeof rm>) => {
  await rm(...args)
  if (step === 'unlinked') die()
}
syncBuiltinESMExports()
const { createFile, replaceFile } = await import('../../../../packages/runtime/src/files.js')
if (operation === 'create') await createFile(record, '{"version":2}')
else await replaceFile(record, '{"version":2}')
throw new Error(`The writer did not stop at ${step}`)
