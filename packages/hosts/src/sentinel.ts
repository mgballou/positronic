import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { replaceFile } from '@positronic/runtime'

import type { HostConfig } from './config.js'
import { save } from './context.js'
import type { FleetContext } from './context.js'
import type { Placed } from './store.js'
import { quote } from './transport.js'

const parses = (text: string): boolean => {
  try { JSON.parse(text); return true } catch { return false }
}

/**
 * Bring the pushed branch to this machine, so the files a sentinel names are
 * there to check. The row's folder moves only by fast-forward, and only when it
 * is still on that branch with no uncommitted change.
 */
function bringHome(context: FleetContext, record: Placed): void {
  if (record.branch === null) return
  try {
    context.git(['fetch', '-q', 'origin'], record.localTop)
    const on = context.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], record.localTop).trim()
    const changed = context.git(['status', '--porcelain', '--untracked-files=no'], record.localTop).trim()
    if (on === record.branch && changed === '') context.git(['merge', '-q', '--ff-only', `origin/${record.branch}`], record.localTop)
  } catch { /* The sentinel's own file check says what did not arrive. */ }
}

/**
 * Copy the agent's sentinel from its host into this run's `sentinels/` folder,
 * where the daemon reads and checks it as it does a local one. Text that does not
 * parse may be half written, so it is copied once it reads the same twice, or at
 * once when the agent has gone (`final`).
 */
export async function pullSentinel(context: FleetContext, host: HostConfig, record: Placed, final: boolean): Promise<Placed> {
  if (record.sentinel === null) return record
  const text = context.shell(host, `f=${quote(record.sentinel)}; if [ -f "$f" ]; then cat "$f"; fi`)
  if (text.trim() === '' || text === record.landed) return record
  const whole = parses(text)
  if (!whole && !final && text !== record.unparsed) return save(context, record, { unparsed: text })
  if (whole) bringHome(context, record)
  const here = record.remoteTop === null ? text : text.replaceAll(`${record.remoteTop}/`, `${record.localTop}/`)
  const folder = join(context.stateDirectory, 'sentinels')
  await mkdir(folder, { recursive: true })
  await replaceFile(join(folder, `${record.task}.json`), here)
  return save(context, record, { landed: text, unparsed: null })
}
