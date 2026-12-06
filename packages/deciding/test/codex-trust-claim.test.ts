import { describe, expect, it } from 'vitest'

import {
  CODEX_TRUST_HOLD_PREFIX,
  codexTrustFor,
  isCodexTrustHold,
  parseCodexProjects,
} from '../src/codex-trust.js'
import { decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunSeed, RunState } from '../src/event.js'
import { absPath, costPerPoint, dollars, instant, mins, percent, taskId, zone } from '../src/primitives.js'
import type { Task } from '../src/queue.js'

const FILE = '/codex/config.toml'

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}
const NOW = instant(1_787_461_650_000)

const projectsOf = (toml: string) => parseCodexProjects(toml)

/** A probe for a cwd that is not a link and sits in a repo at `root`. */
const probe = (cwd: string, root: string | null, real: { cwd?: string; root?: string | null } = {}) => ({
  cwd,
  realCwd: real.cwd ?? cwd,
  root,
  realRoot: real.root === undefined ? root : real.root,
})

describe('reading Codex projects from config.toml', () => {
  it('reads a quoted-path table and its trust level', () => {
    const projects = projectsOf('model = "x"\n\n[projects."/work/repo"]\ntrust_level = "trusted"\n\n[projects.\'/work/lit\']\ntrust_level = "untrusted" # no\n')
    expect(projects.get('/work/repo')).toBe('trusted')
    expect(projects.get('/work/lit')).toBe('untrusted')
  })

  it('reads a path with a quote and a backslash as Codex writes it', () => {
    const odd = '/work/we"ird\\dir'
    expect(projectsOf(`[projects.${JSON.stringify(odd)}]\ntrust_level = "trusted"\n`).get(odd)).toBe('trusted')
  })

  it('does not take a key from another table', () => {
    const projects = projectsOf('[projects."/a"]\nnote = "x"\n[other]\ntrust_level = "trusted"\n')
    expect(projects.get('/a')).toBeNull()
    expect(projects.size).toBe(1)
  })

  it('reads a table of inline entries under [projects]', () => {
    expect(projectsOf('[projects]\n"/a" = { trust_level = "trusted" }\n').get('/a')).toBe('trusted')
  })

  it('yields nothing from text it cannot read', () => {
    expect(projectsOf('[projects."/a"\ntrust_level = "trusted"').size).toBe(0)
    expect(projectsOf('').size).toBe(0)
  })
})

describe('Codex trust at claim: the exact cwd, then its git root', () => {
  it('trusts the exact cwd', () => {
    const verdict = codexTrustFor(projectsOf('[projects."/work/repo"]\ntrust_level = "trusted"\n'), probe('/work/repo', '/work/repo'), FILE)
    expect(verdict).toMatchObject({ trusted: true, entry: '/work/repo', via: 'cwd' })
  })

  it('trusts a subdirectory of a trusted repo through its git root', () => {
    const verdict = codexTrustFor(projectsOf('[projects."/work/repo"]\ntrust_level = "trusted"\n'), probe('/work/repo/src/deep', '/work/repo'), FILE)
    expect(verdict).toMatchObject({ trusted: true, entry: '/work/repo', via: 'root' })
  })

  it('counts a worktree whose main checkout is trusted as trusted', () => {
    // The daemon resolves a linked worktree to its main checkout before it asks.
    const verdict = codexTrustFor(projectsOf('[projects."/work/repo"]\ntrust_level = "trusted"\n'), probe('/work/.wt/repo-feature', '/work/repo'), FILE)
    expect(verdict.trusted).toBe(true)
  })

  it('matches the real path when the written one has no entry', () => {
    const verdict = codexTrustFor(projectsOf('[projects."/real/repo"]\ntrust_level = "trusted"\n'), probe('/link/repo', '/link/repo', { cwd: '/real/repo', root: '/real/repo' }), FILE)
    expect(verdict).toMatchObject({ trusted: true, entry: '/real/repo' })
  })

  it('lets an exact untrusted entry beat a trusted root: the first entry found decides', () => {
    const toml = '[projects."/work/repo"]\ntrust_level = "trusted"\n[projects."/work/repo/sub"]\ntrust_level = "untrusted"\n'
    const verdict = codexTrustFor(projectsOf(toml), probe('/work/repo/sub', '/work/repo'), FILE)
    expect(verdict.trusted).toBe(false)
    expect(verdict.why).toContain('/work/repo/sub')
    expect(verdict.why).toContain('untrusted')
  })

  it('lets an exact entry with no trust level end the search', () => {
    const toml = '[projects."/work/repo"]\ntrust_level = "trusted"\n[projects."/work/repo/sub"]\nnote = "x"\n'
    expect(codexTrustFor(projectsOf(toml), probe('/work/repo/sub', '/work/repo'), FILE).trusted).toBe(false)
  })

  it('gives a plain parent folder no reach below it', () => {
    const verdict = codexTrustFor(projectsOf('[projects."/work"]\ntrust_level = "trusted"\n'), probe('/work/repo', '/work/repo'), FILE)
    expect(verdict.trusted).toBe(false)
    expect(verdict.why).toContain('/work/repo')
    expect(verdict.why).toContain(FILE)
  })

  it('gives a submodule nothing from its superproject: it has no git root', () => {
    const verdict = codexTrustFor(projectsOf('[projects."/work/super"]\ntrust_level = "trusted"\n'), probe('/work/super/vendor/sub', null), FILE)
    expect(verdict.trusted).toBe(false)
    expect(verdict.why).toContain('no git root')
  })

  it('does not trust a relative cwd', () => {
    const verdict = codexTrustFor(projectsOf('[projects."rel/dir"]\ntrust_level = "trusted"\n'), probe('rel/dir', null), FILE)
    expect(verdict.trusted).toBe(false)
    expect(verdict.why).toContain('not an absolute path')
  })

  it('does not trust any cwd when there is no config file', () => {
    const verdict = codexTrustFor(null, probe('/work/repo', '/work/repo'), FILE)
    expect(verdict).toMatchObject({ trusted: false })
    expect(verdict.why).toContain(FILE)
    expect(verdict.why).toContain('no config file')
  })

  it('names the cwd, the file and the root it looked up when nothing matches', () => {
    const verdict = codexTrustFor(projectsOf(''), probe('/work/.wt/feat', '/work/repo'), FILE)
    expect(verdict.why).toBe(`${CODEX_TRUST_HOLD_PREFIX}: Codex does not trust /work/.wt/feat: no entry in ${FILE} for it or its git root /work/repo`)
  })
})

describe('a Codex row held at claim', () => {
  const row: Task = {
    id: taskId('codex-row'),
    budget: dollars(5),
    minutes: mins(30),
    lock: null,
    cwd: absPath('/work/.wt/feat'),
    brief: 'queue/briefs/codex-row.md',
  }
  const hold = { task: row.id, cwd: '/work/.wt/feat', file: FILE, why: `${CODEX_TRUST_HOLD_PREFIX}: Codex does not trust /work/.wt/feat` }
  const dispatching = (over: Partial<RunState>): RunState => ({ ...EMPTY_RUN_STATE(SEED), phase: 'dispatching', queue: [row], ...over })
  const starts = (state: RunState): readonly string[] =>
    decide(state, NOW).commands.flatMap((command) => (command.kind === 'start-task' ? [String(command.task)] : []))

  it('takes no seat, lock or pane while the hold stands, and starts once it lifts', () => {
    expect(starts(dispatching({ heldRows: [hold] }))).toEqual([])
    expect(starts(dispatching({ heldRows: [] }))).toEqual(['codex-row'])
  })

  it('is recognized by its reason, and a hold for another reason is not', () => {
    expect(isCodexTrustHold(hold.why)).toBe(true)
    expect(isCodexTrustHold('disk-low')).toBe(false)
    expect(isCodexTrustHold('paths-overlap: x')).toBe(false)
  })
})
