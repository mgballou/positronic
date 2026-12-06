import type { WeeklyState } from '../../../packages/runtime/src/weekly-files.js'

const escape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const when = (value: number | null): string => value === null ? '—' : new Date(value).toISOString()

export function weeklyStatus(state: WeeklyState, now: number): string {
  const rows = state.history.slice().reverse().map(event => `<tr><td>${when(event.at)}</td><td>${escape(event.run)}</td><td>${escape(event.row ?? '—')}</td><td>${event.action}</td><td>${escape(event.reason)}</td><td>${when(event.until)}</td><td>${escape(event.target ?? '—')}</td></tr>`).join('\n')
  const runs = state.runs.map(run => `<li>${escape(run.occurrence.title)}: ${run.stopped === null ? run.ended ? 'window ended' : 'running' : `stopped — ${escape(run.stopped)}`} (${when(run.occurrence.start)} – ${when(run.occurrence.end)})</li>`).join('')
  const started = new Set(state.history.filter(event => event.action === 'started').map(event => event.row))
  const pending = state.rows.filter(row => !started.has(row.id)).map(row => `<li>${escape(row.id)} (${escape(row.workType)})${row.gpu ? ' — GPU' : ''}</li>`).join('')
  const active = state.running.map(row => `<li>${escape(row.id)} — ${escape(row.pool)}${row.gpu ? ', GPU' : ''}</li>`).join('')
  const rejected = state.refusals.filter(refusal => refusal.active).map(refusal => `<li>${escape(refusal.row ?? 'Planner file')}: ${escape(refusal.reason)} — ${refusal.notified ? 'alert delivered' : `alert retry ${when(refusal.notifyAfter)}`}</li>`).join('')
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="30"><title>Run schedule</title><style>body{font:16px system-ui;margin:2rem;color:#17202a;background:#f5f7fa}table{border-collapse:collapse;width:100%;background:white}td,th{padding:.6rem;text-align:left;border-bottom:1px solid #ccd}h1{font-size:1.6rem}</style><h1>Run schedule</h1><p>Updated ${when(now)}. Times are UTC. Pressure holds recheck at the displayed bound and can continue only until the run cutoff. Pending rows remain until started.</p><ul>${runs}</ul><h2>Planner needs attention</h2><ul>${rejected}</ul><h2>Running</h2><ul>${active}</ul><h2>Pending and rolled work</h2><ul>${pending}</ul><h2>Starts, waits and hand-offs</h2><table><thead><tr><th>At</th><th>Run</th><th>Row</th><th>Action</th><th>Reason</th><th>Bound</th><th>Next run</th></tr></thead><tbody>${rows}</tbody></table></html>\n`
}
