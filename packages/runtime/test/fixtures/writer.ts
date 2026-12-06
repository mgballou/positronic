/**
 * One writer process: `count` sentinels to one path, starting at `startAt`
 * so two of these overlap. Exits non-zero on the first failed write.
 */

import { repository } from '../../src/index.js'
import { sentinel } from '../sentinel.js'

const [path, who, count, startAt] = process.argv.slice(2)
if (path === undefined || who === undefined || count === undefined || startAt === undefined) {
  throw new Error('usage: writer <path> <who> <count> <startAt>')
}

const sentinels = repository('sentinel')
const wait = Number(startAt) - Date.now()
if (wait > 0) await new Promise((done) => setTimeout(done, wait))
for (let i = 0; i < Number(count); i += 1) await sentinels.write(path, sentinel(`${who} ${String(i)}`))
