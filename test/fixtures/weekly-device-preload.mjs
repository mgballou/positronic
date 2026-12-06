// Supply the Linux device inputs to weekly CLI tests on every machine that runs them.
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'

const readFile = fs.readFile
fs.readFile = (path, ...options) => {
  if (path === '/proc/meminfo') return Promise.resolve(Buffer.from('MemAvailable: 16777216 kB\n'))
  if (path === '/proc/vmstat') return Promise.resolve(Buffer.from('pswpin 0\npswpout 0\n'))
  return readFile(path, ...options)
}
syncBuiltinESMExports()
