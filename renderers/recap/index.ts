import { ABANDON_WHY, type ArtifactLink, type RecapData } from '../../packages/deciding/src/recap.js'

/** `text` is what a reader sees at once; `rest` is the remainder, folded away on the page. */
type Row = { text: string; rest?: string; links?: readonly ArtifactLink[] }
type Section = { title: string; rows: Row[]; folds?: boolean }
const time = (at: number) => new Date(at).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
const row = (text: string, rest?: string): Row => rest ? { text, rest } : { text }

const LEAD_LENGTH = 180
const FOLD_AFTER = 8

/** The first sentence, or as much of it as fits, and whatever follows. */
function opening(text: string): [string, string] {
  const all = text.trim()
  // The number that opens a list ends no sentence.
  const sentence = /^(?:\d{1,2}[.)]\s+)?[\s\S]*?[.!?](?=\s+[A-Z0-9"'`([]|\s*$)/.exec(all)?.[0] ?? all
  let end = sentence.length
  if (end > LEAD_LENGTH) {
    const space = sentence.lastIndexOf(' ', LEAD_LENGTH)
    end = space > 0 ? space : LEAD_LENGTH
  }
  const lead = all.slice(0, end).replace(/\s+/g, ' ')
  return [end < sentence.length ? lead + '…' : lead, all.slice(end).trim()]
}

/** A machine reason as words. Free text passes through. */
function words(why: string): string {
  if (why in ABANDON_WHY) return ABANDON_WHY[why as keyof typeof ABANDON_WHY]
  return /^[a-z]+(-[a-z]+)+$/.test(why) ? why.replaceAll('-', ' ') : why
}

/**
 * A task's own report: its opening, what to do next when it did not finish, and the remainder folded.
 * A report that opens with "Blocked" keeps the word, said once, with the reason beside it.
 */
function report(prefix: string, outcome: string, next: string | null, unfinished: boolean): Row {
  const said = outcome.replace(/^\s*blocked[.:]\s*/i, '')
  const start = said === outcome || prefix.endsWith('Blocked. ') ? prefix : prefix + 'Blocked. '
  const [lead, more] = opening(said)
  const [then, after] = unfinished && next ? opening(next) : ['', next ?? '']
  const rest = [more, after && `${then ? 'Then' : 'Next'}: ${after}`].filter(Boolean).join('\n\n')
  return row((start + lead).trimEnd() + (then ? ` Next: ${then}` : ''), rest)
}

function results(data: RecapData, failures: Row[], unfinished: Set<string>): Row[] {
  const rows: Row[] = []
  const links = new Map<string, ArtifactLink[]>()
  for (const link of data.artifactLinks ?? []) {
    const group = links.get(link.task) ?? []
    group.push(link)
    links.set(link.task, group)
  }
  function result(target: Row[], task: string, { text, rest }: Row) {
    if (target === failures) unfinished.add(task)
    target.push({ ...row(`${task} — ${text}`, rest), links: links.get(task) ?? [] })
    links.delete(task)
  }

  const { facts } = data
  const reported = new Set<string>()
  for (const { task, completion } of data.ran) {
    const landed = facts.present.find(p => p.task === task)
    const elsewhere = landed?.elsewhere ? 'Finished elsewhere. ' : ''
    if ('outcome' in completion) {
      const problems = completion.kind === 'unchecked'
        ? completion.problems.map(p => 'name' in p ? `${p.kind} (${p.name})` : p.kind).join(', ')
        : landed?.blocked ? 'Blocked' : ''
      const prefix = elsewhere + (problems ? problems + '. ' : '')
      result(problems ? failures : rows, task, report(prefix, completion.outcome, completion.next, problems !== ''))
    } else {
      const reason = 'why' in completion ? completion.why : 'reason' in completion ? completion.reason : completion.kind
      result(failures, task, row(words(reason)))
    }
    reported.add(task)
  }
  for (const p of facts.present) {
    if (reported.has(p.task)) continue
    const prefix = p.blocked ? 'Blocked. ' : p.elsewhere ? 'Finished elsewhere. ' : ''
    result(p.blocked ? failures : rows, p.task, report(prefix, p.outcome, p.next, p.blocked === true))
  }
  for (const drop of facts.dropped) {
    if (!reported.has(drop.task)) result(failures, drop.task, row(words(drop.why)))
  }
  for (const task of links.keys()) result(rows, task, row('Declared files'))
  return rows
}

/** Rows that say the same of many tasks become one row that names them. */
function sameForMany(rows: Row[]): Row[] {
  const tasks = new Map<string, string[]>()
  const parts = (text: string) => /^(\S+) — (Unmeasured\. .*)$/.exec(text)
  for (const { text } of rows) {
    const [, task, said] = parts(text) ?? []
    if (task && said) tasks.set(said, [...tasks.get(said) ?? [], task])
  }
  return rows.flatMap(item => {
    const [, task, said] = parts(item.text) ?? []
    const all = said === undefined ? undefined : tasks.get(said)
    if (!all || all.length < 2) return [item]
    return all[0] === task ? [row(`${all.length} tasks — ${said}`, all.join(', '))] : []
  })
}

function refused(data: RecapData): Row[] {
  const byWhy = new Map<string, string[]>()
  for (const { row: name, why } of data.refusedRows) byWhy.set(why, [...byWhy.get(why) ?? [], name])
  return [...byWhy].map(([why, names]) => row(`Refused ${names.join(', ')} — ${words(why)}`))
}

/** One row for each thing that could not be said, however many times it was tried. */
function undelivered(data: RecapData): Row[] {
  const groups = new Map<string, { head: string; short: string; why: string; count: number }>()
  for (const { prompt, to, why } of data.undelivered) {
    // A refused command repeats the whole prompt; its own error message is the reason.
    const short = /"message":"((?:[^"\\]|\\.)*)"/.exec(why)?.[1] ?? opening(why)[0]
    const head = `Could not deliver ${prompt} to ${to}`
    const key = JSON.stringify([head, short])
    groups.set(key, { head, short, why, count: (groups.get(key)?.count ?? 0) + 1 })
  }
  return [...groups.values()].map(({ head, short, why, count }) =>
    row(`${head}${count > 1 ? ` (${count} times)` : ''} — ${short}`, why.trim() === short ? undefined : why.trim()))
}

function decisions(data: RecapData): Row[] {
  const rows: Row[] = []
  const unworded: number[] = []
  for (const decision of data.waiting) {
    const { text } = decision as { text?: string }
    if (text) rows.push(row(`Decision ${decision.id} — ${text}`))
    else unworded.push(decision.id)
  }
  const many = unworded.length > 1
  if (unworded.length) rows.push(row(`Decision${many ? 's' : ''} ${unworded.join(', ')}. The record holds only ` +
    `${many ? 'the numbers; the questions are' : 'its number; the question is'} on your decisions page.`))
  return rows
}

function uncommitted(paths: readonly string[]): Row[] {
  if (paths.length < 2) return paths.map(path => row(`Uncommitted changes — ${path}`))
  return [row(`${paths.length} uncommitted changes — ${paths.slice(0, 2).join(', ')}`, paths.slice(2).join('\n'))]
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

function sections(data: RecapData, unfinished: Set<string>): Section[] {
  const { facts, settled, stopped } = data
  const failures: Row[] = []
  const finished = results(data, failures, unfinished)
  const broke = new Map<string, number>()
  for (const { what, fault } of data.broke) {
    const detail = Object.entries(fault).filter(([key]) => key !== 'kind')
      .map(([key, value]) => `${key}: ${String(value)}`).join(', ')
    const said = detail ? `${what} — ${detail}` : what
    broke.set(said, (broke.get(said) ?? 0) + 1)
  }
  failures.push(...[...broke].map(([said, count]) => row(count > 1 ? `${said} (${count} times)` : said)))
  failures.push(...refused(data), ...undelivered(data))
  const attention = decisions(data)
  if (unfinished.size) attention.push(row(`${unfinished.size} task${unfinished.size > 1 ? 's' : ''} blocked or failed: ` +
    `${[...unfinished].join(', ')}. See What went wrong.`))
  for (const c of facts.unsignedCommits ?? []) attention.push(row(`Unsigned commit for ${c.task} — ${c.message}`))
  attention.push(...uncommitted(settled?.dirty ?? []))
  const notes: Row[] = []
  if (stopped) notes.push(row(`Stopped by ${stopped.by.kind} at ${time(stopped.at)}`))
  if (settled) {
    const { push } = settled
    if ('detail' in push) failures.push(row(`Push ${push.kind} — ${push.detail}`))
    else if ('why' in push) notes.push(row(`Push skipped — ${push.why}`))
    else notes.push(row(push.kind === 'pushed' ? `Commits pushed: ${push.commits}` : 'No commits to push.'))
  }
  const pending = data.stillGoing.map(s => row(`${s.task} still running, due by ${time(s.by)}`))
  for (const task of facts.unstarted) {
    const held = facts.held?.find(h => h.task === task)
    pending.push(row(`${task} never started` + (held ? ` — ${words(held.why)}` : '')))
  }
  const known = new Set([...facts.unstarted, ...facts.present.map(p => p.task), ...facts.dropped.map(d => d.task),
    ...data.stillGoing.map(s => s.task), ...data.ran.map(r => r.task)])
  for (const task of facts.expected) if (!known.has(task)) pending.push(row(`No result for ${task}`))
  for (const a of data.ambiguities) notes.push(row(`${a.name} resolved to ${a.chose}. Other matches: ${a.alsoNamed.join(', ')}`))
  return [
    { title: 'Needs your attention', rows: attention },
    { title: 'Finished', rows: finished, folds: true },
    { title: 'What went wrong', rows: failures },
    { title: 'Outstanding', rows: pending },
    { title: 'Run notes', rows: notes },
    { title: 'Carried forward', rows: data.carried.map(c => row(c.what)) },
    { title: 'Ideas', rows: data.seeds.map(s => row(s.what)) },
    { title: 'Usage', rows: sameForMany(usage(data)), folds: true },
  ].filter(section => section.rows.length)
}

/**
 * The counts, with `finished` made to match the rows under Finished. The receipt counts the run's
 * own `finished` completions: a blocked one of those comes out, and work finished elsewhere goes in.
 */
function headline(data: RecapData, unfinished: ReadonlySet<string>): string {
  const { finished, queued, needsHim } = data.counts
  const ran = new Set(data.ran.map(r => r.task))
  const blocked = data.ran.filter(r => r.completion.kind === 'finished' && unfinished.has(r.task)).length
  const elsewhere = data.facts.present.filter(p => !p.blocked && !ran.has(p.task)).length
  return [`${finished - blocked + elsewhere} finished`, unfinished.size ? `${unfinished.size} blocked or failed` : '',
    `${queued} queued`, `${needsHim} awaiting your decision`].filter(Boolean).join(' · ')
}

/** When the run's record closed, or else its last report, so two recaps cannot be taken for each other. */
function closedAt(data: RecapData): string {
  const reports = data.ran.flatMap(({ completion }) => 'at' in completion ? [completion.at] : [])
  const at = data.settled?.at ?? data.stopped?.at ?? (reports.length ? Math.max(...reports) : undefined)
  return at === undefined ? '' : `Run closed ${time(at)}`
}

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const prose = (s: string) => escape(s.replace(/\s+/g, ' ')).replace(/[\\`*_{}[\]!|~]/g, '\\$&')

function formatRow({ text, rest, links }: Row, html: boolean): string {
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
  const line = items.join(' · ')
  return html && rest ? `${line}<details><summary>More</summary><p>${escape(rest)}</p></details>` : line
}

const style = `
body{margin:auto;max-width:42rem;padding:1rem;color:#19343c;background:#f3f6f5;
font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
h1{font-size:1.55rem;line-height:1.3;border-top:.3rem solid #007568;padding-top:1rem}
h2{font-size:1.12rem;margin:1.6rem 0 .5rem;color:#00594f}
ul{list-style:none;margin:0;padding:0;background:white;border-radius:.6rem}
li{padding:.8rem 1rem}li+li{border-top:1px solid #dce5e4}
a{display:inline-block;color:#005a99;padding:.35rem 0;text-underline-offset:.18em}
.when{color:#4c636b;margin-top:-.5rem}
summary{cursor:pointer;padding:.6rem 0;color:#005a99}
details p{margin:0;white-space:pre-line;color:#33494f}
.section>summary{font-size:1.12rem;font-weight:700;margin-top:1rem;color:#00594f}`

export function renderRecap(data: RecapData): { markdown: string; html: string } {
  const unfinished = new Set<string>()
  const parts = sections(data, unfinished)
  const summary = headline(data, unfinished)
  const closed = closedAt(data)
  const markdown = [`# ${summary}`, ...closed ? [closed] : []]
  const html = [`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Run recap</title><style>${style}</style></head><body><main><h1>${summary}</h1>`]
  if (closed) html.push(`<p class="when">${closed}</p>`)
  for (const { title, rows, folds } of parts) {
    markdown.push(`## ${title}`, rows.map(r => '- ' + formatRow(r, false)).join('\n'))
    const items = ['<ul>', ...rows.map(r => `<li>${formatRow(r, true)}</li>`), '</ul>']
    html.push(...folds && rows.length > FOLD_AFTER
      ? [`<details class="section"><summary>${title} (${rows.length})</summary>`, ...items, '</details>']
      : [`<section><h2>${title}</h2>`, ...items, '</section>'])
  }
  if (parts.some(part => part.rows.some(r => r.rest))) {
    markdown.push('Some rows above are cut short. The recap page holds the full text: `positronic recap <run> --path`')
  }
  return { markdown: markdown.join('\n\n') + '\n', html: html.join('\n') + '</main></body></html>\n' }
}
