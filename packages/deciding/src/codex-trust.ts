/**
 * Whether Codex trusts a directory, read from the text of its `config.toml`.
 *
 * Codex asks about a directory it does not trust, and the question eats the
 * prompt of the row that opened there. The daemon holds such a row at claim
 * (`task.held`) and never writes Codex trust: that is the person's setting.
 *
 * Codex makes two lookups in `[projects."<path>"]`, in this order, and stops at
 * the first entry it finds, whatever its level:
 *
 * 1. the exact cwd, as written and then canonicalized;
 * 2. the root of the git repository holding the cwd, as written and then
 *    canonicalized. A linked worktree has its main checkout as its root.
 *
 * Nothing else counts: a plain parent folder covers nothing below it, and a
 * submodule has no git root, so it gets nothing from its superproject. So an
 * exact `untrusted` entry beats a trusted root.
 *
 * Pure: the daemon reads the file, resolves real paths and asks git for the
 * root, then passes the answers in.
 */

/** Every hold this module writes starts with this, so a gate knows its own. */
export const CODEX_TRUST_HOLD_PREFIX = 'trust-codex'

export const isCodexTrustHold = (why: string): boolean => why.startsWith(CODEX_TRUST_HOLD_PREFIX)

/** Each `[projects."<path>"]` entry with its `trust_level`, or `null` when it has none. */
export type CodexProjects = ReadonlyMap<string, string | null>

/**
 * The project entries in a `config.toml`. It reads the two shapes Codex and
 * `positronic install` write: a `[projects."<path>"]` table with a
 * `trust_level` line, and an inline entry under a bare `[projects]` table.
 * A line it cannot read adds no entry, so the directory reads as untrusted.
 */
export function parseCodexProjects(text: string): CodexProjects {
  const projects = new Map<string, string | null>()
  let table: 'none' | 'projects' | 'entry' | 'other' = 'none'
  let entry: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = withoutComment(raw).trim()
    if (line === '') continue
    if (line.startsWith('[')) {
      const header = headerOf(line)
      if (header === null) { table = 'other'; entry = null; continue }
      if (header.length === 1 && header[0] === 'projects') { table = 'projects'; entry = null; continue }
      if (header.length === 2 && header[0] === 'projects' && header[1] !== undefined) {
        table = 'entry'
        entry = header[1]
        if (!projects.has(entry)) projects.set(entry, null)
        continue
      }
      table = 'other'
      entry = null
      continue
    }
    if (table === 'entry' && entry !== null) {
      const level = /^trust_level\s*=\s*(.+)$/.exec(line)
      const value = level?.[1] === undefined ? null : stringOf(level[1].trim())
      if (value !== null) projects.set(entry, value)
    } else if (table === 'projects') {
      const inline = /^("(?:[^"\\]|\\.)*"|'[^']*')\s*=\s*\{(.*)\}$/.exec(line)
      const key = inline?.[1] === undefined ? null : stringOf(inline[1])
      if (key === null) continue
      const level = /trust_level\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/.exec(inline?.[2] ?? '')
      projects.set(key, level?.[1] === undefined ? null : stringOf(level[1]))
    }
  }
  return projects
}

/** `[a.b."c d"]` as its parts, or `null` for a header this reader does not take. */
function headerOf(line: string): readonly string[] | null {
  if (!line.endsWith(']') || line.startsWith('[[')) return null
  const parts: string[] = []
  let rest = line.slice(1, -1).trim()
  while (rest !== '') {
    const quoted = /^("(?:[^"\\]|\\.)*"|'[^']*')\s*/.exec(rest)
    const bare = /^([A-Za-z0-9_-]+)\s*/.exec(rest)
    const taken = quoted ?? bare
    if (taken?.[1] === undefined) return null
    const part = quoted === null ? taken[1] : stringOf(taken[1])
    if (part === null) return null
    parts.push(part)
    rest = rest.slice(taken[0].length)
    if (rest === '') break
    if (!rest.startsWith('.')) return null
    rest = rest.slice(1).trimStart()
    if (rest === '') return null
  }
  return parts.length === 0 ? null : parts
}

/** A TOML basic or literal string, or `null` when it is neither. */
function stringOf(token: string): string | null {
  if (token.startsWith("'") && token.endsWith("'") && token.length >= 2) return token.slice(1, -1)
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    try {
      const value: unknown = JSON.parse(token)
      return typeof value === 'string' ? value : null
    } catch {
      return null
    }
  }
  return null
}

/** The line without a `#` comment, keeping a `#` inside a string. */
function withoutComment(line: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (quote === '"' && char === '\\') { i += 1; continue }
    if (quote !== null) { if (char === quote) quote = null; continue }
    if (char === '"' || char === "'") quote = char
    else if (char === '#') return line.slice(0, i)
  }
  return line
}

/** What the daemon learned about a cwd: its spellings and the root of its git repository. */
export type CodexTrustProbe = {
  readonly cwd: string
  /** The cwd with symlinks resolved; the cwd itself when it cannot be. */
  readonly realCwd: string
  /** The git root as Codex reads it (a worktree's main checkout), or `null`. */
  readonly root: string | null
  readonly realRoot: string | null
}

export type CodexTrustVerdict =
  | { readonly trusted: true; readonly entry: string; readonly via: 'cwd' | 'root'; readonly why: string }
  | { readonly trusted: false; readonly why: string }

const refuse = (detail: string): CodexTrustVerdict => ({ trusted: false, why: `${CODEX_TRUST_HOLD_PREFIX}: ${detail}` })

/**
 * Whether Codex would open `probe.cwd` without asking. `projects` is `null`
 * when there is no readable `config.toml`; `file` names it for the reason.
 * The reason names the cwd, the file and the root it looked up.
 */
export function codexTrustFor(projects: CodexProjects | null, probe: CodexTrustProbe, file: string): CodexTrustVerdict {
  if (!probe.cwd.startsWith('/')) return refuse(`Codex does not trust ${probe.cwd}: it is not an absolute path`)
  if (projects === null) return refuse(`Codex does not trust ${probe.cwd}: no config file at ${file}`)

  const found = (path: string, real: string, via: 'cwd' | 'root'): CodexTrustVerdict | null => {
    for (const key of path === real ? [path] : [path, real]) {
      if (!projects.has(key)) continue
      const level = projects.get(key) ?? null
      const what = via === 'cwd' ? 'the entry for it' : 'the entry for its git root'
      return level === 'trusted'
        ? { trusted: true, entry: key, via, why: `${what}, ${key}, is trusted` }
        : refuse(`Codex does not trust ${probe.cwd}: ${what}, ${key}, in ${file} is ${level ?? 'missing a trust level'}`)
    }
    return null
  }

  const exact = found(probe.cwd, probe.realCwd, 'cwd')
  if (exact !== null) return exact
  if (probe.root === null) {
    return refuse(`Codex does not trust ${probe.cwd}: no entry in ${file} for it, and it has no git root (a submodule, a bare repo or a plain folder gets none)`)
  }
  const root = found(probe.root, probe.realRoot ?? probe.root, 'root')
  if (root !== null) return root
  return refuse(`Codex does not trust ${probe.cwd}: no entry in ${file} for it or its git root ${probe.root}`)
}
