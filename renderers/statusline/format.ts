import type { InstanceStatus } from '../../packages/deciding/src/read-model-v3.js'

export const refreshIntervalMs = 60_000

// Reserve two cells for wide glyphs. Never split a surrogate or pass terminal controls through.
function clip(text: string, width: number): string {
  let result = ''
  for (const char of text.replace(/\p{Cc}|\p{Zl}|\p{Zp}/gu, ' ')) {
    width -= char.codePointAt(0)! >= 0x1100 ? 2 : 1
    if (width < 0) break
    result += char
  }
  return result
}

/** Pass the last good snapshot with refreshFailed on a failed poll. */
export function formatStatusLine(model: Partial<InstanceStatus>, width: number, refreshFailed = false): string {
  const known = (path: string) => !model.unrecorded?.some(p => path === p || path.startsWith(p + '/'))
  const r = known('/displayRunId') ? model.runs?.findIndex(run => run.id === model.displayRunId) ?? -1 : -1
  const p = known('/displayBudgetPoolId') ? model.pools?.findIndex(pool => pool.id === model.displayBudgetPoolId) ?? -1 : -1
  const run = model.runs?.[r]
  const pool = model.pools?.[p]
  // No live run is known, which is not the same as a run with no recorded title.
  const idle = known('/displayRunId') && model.runs?.length === 0
  const title = idle ? 'no run' : (known(`/runs/${r}/title`) && run?.title) || 'unknown'
  const phase = idle ? 'idle' : (known(`/runs/${r}/phase`) && run?.phase) || 'unknown'
  const count = known('/handoffSummary/activeCount') ? model.handoffSummary?.activeCount ?? 'unknown' : 'unknown'
  const field = (key: string) => known(`/pools/${p}/${key}`)
  const stale = refreshFailed || model.stale || (field('amountFreshness') && pool?.amountFreshness === 'stale') || (field('freshness') && pool?.freshness === 'stale')
  const percent = field('percent') && pool?.percent != null ? `${+pool.percent.toFixed(1)}%` : 'unknown'
  const whole = field('whole') && pool?.whole != null ? `/${pool.whole}` : ''
  const unit = field('unit') && pool?.unit ? ' ' + pool.unit : ''
  const reading = field('amount') && pool?.amount != null ? pool.amount + whole + unit : percent
  const prefix = stale ? 'stale ' : ''
  // The display pool is only the first configured one when none has a reading, so naming it says nothing.
  const read = reading !== 'unknown'
  const label = read && pool && field('id') ? pool.id + ' ' : ''
  const full = ` | ${phase} | ${count} handoffs | ${read ? label + reading : 'usage unknown'}`
  const tail = full.length + prefix.length + 8 <= width ? full : ` ${phase} H:${count} ${reading}`
  return clip(prefix + clip(title, width - prefix.length - tail.length) + tail, width)
}
