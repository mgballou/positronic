import type { ArtifactLink, RecapData } from '../../packages/deciding/src/recap.js'

type Row = { text: string; links?: readonly ArtifactLink[] }
type Section = { title: string; rows: Row[] }
const time = (at: number) => new Date(at).toISOString().replace('T', ' ').replace('.000Z', ' UTC')
const row = (text: string): Row => ({ text })

function results(data: RecapData, failures: Row[]): Row[] {
  const rows: Row[] = []
  const links = new Map<string, ArtifactLink[]>()
  for (const link of data.artifactLinks ?? []) {
    const group = links.get(link.task) ?? []
    group.push(link)
    links.set(link.task, group)
  }
  function result(target: Row[], task: string, text: string) {
    target.push({ text: `${task} — ${text}`, links: links.get(task) ?? [] })
    links.delete(task)
  }

  const { facts } = data
  const reported = new Set<string>()
  for (const { task, completion } of data.ran) {
    const landed = facts.present.find(p => p.task === task)
    const prefix = landed?.elsewhere ? 'Finished elsewhere. ' : ''
    if ('outcome' in completion) {
      const next = completion.next ? ` Next: ${completion.next}` : ''
      const problems = completion.kind === 'unchecked'
        ? completion.problems.map(p => 'name' in p ? `${p.kind} (${p.name})` : p.kind).join(', ')
        : landed?.blocked ? 'Blocked' : ''
      result(problems ? failures : rows, task,
        prefix + (problems ? problems + '. ' : '') + completion.outcome + next)
    } else {
      const reason = 'why' in completion ? completion.why : 'reason' in completion ? completion.reason : completion.kind
      result(failures, task, reason)
    }
    reported.add(task)
  }
  for (const p of facts.present) {
    if (reported.has(p.task)) continue
    result(p.blocked ? failures : rows, p.task, (p.blocked ? 'Blocked. ' : p.elsewhere ? 'Finished elsewhere. ' : '') +
      p.outcome + (p.next ? ` Next: ${p.next}` : ''))
  }
  for (const drop of facts.dropped) {
    if (!reported.has(drop.task)) result(failures, drop.task, drop.why)
  }
  for (const task of links.keys()) result(rows, task, 'Declared files')
  return rows
}

function usage(data: RecapData): Row[] {
  const rows = data.ran.map(({ task, spend, spendLine }) => row(`${task} — ` + (spendLine ??
    (spend.kind === 'measured' ? `$${spend.dollars} (${spend.from})` : `Unmeasured. ${spend.why}`))))
  if (data.chatShare) rows.push(row(data.chatShare))
  for (const lane of data.laneBudgetProjection ?? []) {
    rows.push(row(`${lane.lane} — ${lane.spent ?? 'Unknown'} of ${lane.whole} ${lane.unit} used. ` +
      `Resets in ${lane.timeline.daysLeft} days. ${lane.forecast.why}`))
  }
  for (const r of data.routing ?? []) {
    rows.push(row(`${r.task} — ${r.workKind} on ${r.model}, ${r.effort} effort (${r.source})`))
  }
  return rows.length ? rows : [row('No usage recorded.')]
}

function sections(data: RecapData): Section[] {
  const { facts, settled, stopped } = data
  const failures: Row[] = []
  const finished = results(data, failures)
  for (const { what, fault } of data.broke) {
    const detail = Object.entries(fault).filter(([key]) => key !== 'kind')
      .map(([key, value]) => `${key}: ${String(value)}`).join(', ')
    failures.push(row(detail ? `${what} — ${detail}` : what))
  }
  for (const r of data.refusedRows) failures.push(row(`Refused ${r.row} — ${r.why}`))
  for (const u of data.undelivered) failures.push(row(`Could not deliver ${u.prompt} to ${u.to} — ${u.why}`))
  const attention = data.waiting.map(w => row(`Decision ${w.id}`))
  for (const c of facts.unsignedCommits ?? []) attention.push(row(`Unsigned commit for ${c.task} — ${c.message}`))
  for (const path of settled?.dirty ?? []) attention.push(row(`Uncommitted changes — ${path}`))
  const notes: Row[] = []
  if (stopped) notes.push(row(`Stopped by ${stopped.by.kind} at ${time(stopped.at)}`))
  if (settled) {
    const { push } = settled
    if ('detail' in push) failures.push(row(`Push ${push.kind} — ${push.detail}`))
    else if ('why' in push) notes.push(row(`Push skipped — ${push.why}`))
    else notes.push(row(push.kind === 'pushed' ? `Commits pushed: ${push.commits}` : 'Workspace up to date.'))
  }
  const pending = data.stillGoing.map(s => row(`${s.task} still running, due by ${time(s.by)}`))
  for (const task of facts.unstarted) {
    const held = facts.held?.find(h => h.task === task)
    pending.push(row(`${task} never started` + (held ? ` — ${held.why}` : '')))
  }
  const known = new Set([...facts.unstarted, ...facts.present.map(p => p.task), ...facts.dropped.map(d => d.task),
    ...data.stillGoing.map(s => s.task), ...data.ran.map(r => r.task)])
  for (const task of facts.expected) if (!known.has(task)) pending.push(row(`No result for ${task}`))
  for (const a of data.ambiguities) notes.push(row(`${a.name} resolved to ${a.chose}. Other matches: ${a.alsoNamed.join(', ')}`))
  return [
    { title: 'Needs your attention', rows: attention },
    { title: 'Finished', rows: finished },
    { title: 'What went wrong', rows: failures },
    { title: 'Outstanding', rows: pending },
    { title: 'Run notes', rows: notes },
    { title: 'Carried forward', rows: data.carried.map(c => row(c.what)) },
    { title: 'Ideas', rows: data.seeds.map(s => row(s.what)) },
    { title: 'Usage', rows: usage(data) },
  ].filter(section => section.rows.length)
}

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const prose = (s: string) => escape(s.replace(/\s+/g, ' ')).replace(/[\\`*_{}[\]!|~]/g, '\\$&')

function formatRow({ text, links }: Row, html: boolean): string {
  const encode = html ? escape : prose
  const items = [encode(text)]
  for (const { title, href } of links ?? []) {
    const label = encode(title)
    if (!href || /[\p{Cc}\\]/u.test(href) || /^(?:\/\/|(?!https?:\/\/|file:\/\/\/)[^/?#]*:)/i.test(href.trim())) {
      items.push(label)
      continue
    }
    const url = href.replace(/[\s<>"'()`]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    items.push(html ? `<a href="${escape(url)}">${label}</a>` : `[${label}](${escape(url)})`)
  }
  return items.join(' · ')
}

const style = `
body{margin:auto;max-width:42rem;padding:1rem;color:#19343c;background:#f3f6f5;
font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
h1{font-size:1.55rem;line-height:1.3;border-top:.3rem solid #007568;padding-top:1rem}
h2{font-size:1.12rem;margin:1.6rem 0 .5rem;color:#00594f}
ul{list-style:none;margin:0;padding:0;background:white;border-radius:.6rem}
li{padding:.8rem 1rem}li+li{border-top:1px solid #dce5e4}
a{display:inline-block;color:#005a99;padding:.35rem 0;text-underline-offset:.18em}`

export function renderRecap(data: RecapData): { markdown: string; html: string } {
  const { finished, queued, needsHim } = data.counts
  const summary = `${finished} finished · ${queued} queued · ${needsHim} awaiting your decision`
  const markdown = [`# ${summary}`]
  const html = [`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Run recap</title><style>${style}</style></head><body><main><h1>${summary}</h1>`]
  for (const { title, rows } of sections(data)) {
    markdown.push(`## ${title}`, rows.map(r => '- ' + formatRow(r, false)).join('\n'))
    html.push(`<section><h2>${title}</h2><ul>`, ...rows.map(r => `<li>${formatRow(r, true)}</li>`), '</ul></section>')
  }
  return { markdown: markdown.join('\n\n') + '\n', html: html.join('\n') + '</main></body></html>\n' }
}
