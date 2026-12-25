import { appendFile } from 'node:fs/promises'
import { vi } from 'vitest'

import type { HeldEventLog as Log } from '../../src/held-log.js'
import { HeldEventLog } from '../../src/held-log.js'

/** Counts each event the daemon looks at in the log it already holds, from now until the mocks are restored. */
export function countEventsLookedAt(): () => number {
  const held = Object.getOwnPropertyDescriptor(HeldEventLog.prototype, 'events')!.value as Log['events']
  let looked = 0
  vi.spyOn(HeldEventLog.prototype, 'events').mockImplementation(async function (this: Log) {
    return new Proxy(await held.call(this), {
      get(events, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) looked += 1
        return Reflect.get(events, key, receiver) as unknown
      },
    })
  })
  return () => looked
}

/** Makes a run's log longer by `count` lines that change nothing in the run. */
export async function lengthenLog(log: Pick<Log, 'path' | 'events'>, count: number, at: number): Promise<void> {
  const last = Number((await log.events()).at(-1)!.id)
  const lines = Array.from({ length: count }, (_, index) => `${JSON.stringify({
    kind: 'daemon.fault_observed', at, operation: 'test', message: `line ${index}`, id: String(last + index + 1).padStart(12, '0'),
  })}\n`)
  await appendFile(log.path, lines.join(''))
}
