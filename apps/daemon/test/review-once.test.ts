/**
 * A code sentinel naming a PR files one review row, on the
 * model tier above the code's author, before the sentinel is consumed, and a PR
 * that already has a review filed or in flight gets no second one.
 *
 * Each case boots the daemon (`boot`) against a scratch instance and drives its
 * real input tick (`readInputs`): a code row arrives by control file, starts on
 * a logged model, and writes its sentinel.
 */
import { access, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { absPath, decide, dollars, instant, mins, paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import type { RunState } from '../../../packages/deciding/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { canonicalPr, fileReviewOnce, retireReviewBeforeSeen, reviewNamesFor } from '../src/review-once.js'

const TIERS = {
  models: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'],
  suggestion: 'test order; not a measurement',
}

const PR = 'https://github.com/example-org/positronic/pull/317'

const BRIEF = `## Goal
Make the report say done.

## Intended result
The report file lists every finished row.

## Check

\`\`\`sh
pnpm exec vitest run report
\`\`\`
`

const REPORT = {
  goal: 'Make the report say done.',
  intendedResult: 'The report file lists every finished row.',
  resultReached: true,
  check: 'pnpm exec vitest run report',
  checkOutput: '1 file; 3 tests passed',
}

type Events = Array<Record<string, unknown>>

type Row = {
  readonly id: string
  /** The model `task.started` records; `null` is the CLI's own default. */
  readonly model: string | null
  readonly class?: string
  /** The PR the row's sentinel names, if any. */
  readonly pr?: string
}

type Night = {
  readonly folder: string
  readonly events: Events
  readonly state: RunState
  readonly laneFiles: readonly string[]
  /** Input ticks that threw: the daemon dying mid-tick. */
  readonly deaths: number
}

const RUN = 'review-once-run'

/** Each row's work folder, with the output and self-check its sentinel declares, and its control-file add. */
async function addRows(scratch: string, instanceState: string, rows: readonly Row[], run = RUN): Promise<void> {
  for (const [at, row] of rows.entries()) {
    const cwd = join(scratch, 'work', row.id)
    await mkdir(cwd, { recursive: true })
    await writeFile(join(cwd, 'result.md'), 'Produced output.\n')
    await writeFile(join(cwd, 'self-check.json'), JSON.stringify(REPORT))
    await writeFile(join(instanceState, 'control', `${run}-${String(at + 1).padStart(3, '0')}-add.json`), JSON.stringify({
      kind: 'add',
      runId: run,
      task: { id: row.id, budget: 1, minutes: 5, lock: null, cwd, brief: BRIEF, class: row.class ?? 'code' },
      origin: { kind: 'human', via: 'cli' },
    }))
  }
}

const exists = async (path: string): Promise<boolean> => access(path).then(() => true, () => false)

/** Log each row's start on its model, then write its done sentinel, dated after the start. */
async function finishRows(log: DaemonSession['log'], instanceState: string, rows: readonly Row[]): Promise<void> {
  const startedAt = Date.now()
  for (const row of rows) {
    await log.append({
      at: instant(startedAt), kind: 'task.started', task: taskId(row.id), pane: paneId(`pane-${row.id}`),
      model: row.model, effort: null, origin: { kind: 'core', rule: ruleId('daemon-test-start') }, causedBy: null,
    })
    const sentinel = join(instanceState, 'sentinels', `${row.id}.json`)
    await writeFile(sentinel, JSON.stringify({
      task: row.id, finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'done',
      outcome: row.pr === undefined ? 'Produced result.md.' : `Opened ${row.pr}.`, next: null,
      produced: [{ kind: 'finding', title: 'Result', path: 'result.md', lead: 'Produced output.' }],
      checks: [{ kind: 'self-check', name: 'pnpm exec vitest run report', result: 'passed', evidence: '1 file; 3 tests passed' }],
      ...(row.pr === undefined ? {} : { pr: row.pr }),
    }))
    const fresh = new Date(startedAt + 1000)
    await utimes(sentinel, fresh, fresh)
  }
}

/** The scratch instance a night runs in; a later run boots on the same one. */
type Instance = {
  readonly folder: string
  readonly instanceState: string
  /** Boot run `run` on this instance, stopped by its own control file. */
  readonly bootRun: (run: string) => Promise<DaemonSession>
}

/**
 * Boot a night lane, add `rows` by control file, start each on its model, write
 * each one's done sentinel, and run the input tick `ticks` times. `beforeTick`
 * may wrap the log before the sentinel tick. `afterTicks` may drive the run on;
 * `nextRun` runs after this run closes, on the same instance.
 */
async function night(
  rows: readonly Row[],
  options: {
    readonly tiers?: typeof TIERS | null
    readonly ticks?: number
    readonly beforeTick?: (log: { append: (draft: never) => Promise<unknown> }, folder: string) => void
    readonly prepare?: (folder: string) => Promise<void>
    readonly inspect?: (folder: string) => Promise<void>
    readonly afterTicks?: (session: DaemonSession, instance: Instance) => Promise<void>
    readonly nextRun?: (instance: Instance) => Promise<void>
  } = {},
): Promise<Night> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-review-once-'))
  try {
    const home = join(scratch, 'home')
    const state = join(scratch, 'state')
    const folder = join(scratch, 'instance')
    const fakeBin = join(scratch, 'bin')
    const instanceState = join(state, 'positronic', 'review-once')
    await Promise.all([
      mkdir(home, { recursive: true }), mkdir(folder), mkdir(fakeBin),
      mkdir(join(instanceState, 'control'), { recursive: true }),
      mkdir(join(instanceState, 'sentinels'), { recursive: true }),
    ])
    await options.prepare?.(folder)

    const answers = ['review-once', folder, 'claude', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    const tiers = options.tiers === undefined ? TIERS : options.tiers
    if (tiers !== null) config.reviewTiers = tiers
    await writeConfig(config)
    const bootRun = async (run: string): Promise<DaemonSession> => {
      await writeFile(join(instanceState, 'control', `${run}-000-stop.json`), JSON.stringify({
        kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
      }))
      return boot(['--config', folder, '--lane', 'night', '--run', run], {
        ...process.env,
        HOME: home,
        PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
        XDG_STATE_HOME: state,
      })
    }
    const instance: Instance = { folder, instanceState, bootRun }
    await addRows(scratch, instanceState, rows)

    const prepared = await bootRun(RUN)
    let closed = false
    try {
      await prepared.readInputs()
      await finishRows(prepared.log, instanceState, rows)
      options.beforeTick?.(prepared.log as unknown as { append: (draft: never) => Promise<unknown> }, folder)
      let last: RunState | undefined
      let deaths = 0
      for (let tick = 0; tick < (options.ticks ?? 2); tick += 1) {
        try {
          last = (await prepared.readInputs()).state
        } catch {
          // A tick that dies is the daemon dying; the next tick is its successor.
          deaths += 1
        }
      }
      await options.afterTicks?.(prepared, instance)
      await options.inspect?.(folder)
      const laneFiles = await readdir(join(folder, 'queue', 'night')).catch(() => [] as string[])
      const result = {
        folder,
        events: (await prepared.log.events()) as unknown as Events,
        state: last ?? (() => { throw new Error('no input tick finished') })(),
        laneFiles: laneFiles.filter((name) => name.endsWith('.json')).sort(),
        deaths,
      }
      closed = true
      await prepared.close()
      await options.nextRun?.(instance)
      return result
    } finally {
      if (!closed) await prepared.close()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

const kinds = (events: Events, kind: string): Events => events.filter((event) => event['kind'] === kind)
const faults = (events: Events): Events => kinds(events, 'fault.raised')
const seenTasks = (events: Events): string[] => kinds(events, 'sentinel.seen').map((event) => String(event['task']))

describe('a code sentinel naming a PR files a review above the code model', () => {
  it('files one review row, which starts on the tier above the author', async () => {
    const result = await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }])

    expect(faults(result.events)).toEqual([])
    expect(seenTasks(result.events)).toEqual(['code-row'])
    expect(result.laneFiles).toEqual(['review-positronic-317.json'])

    const review = result.state.queue.find((task) => String(task.id) === 'review-positronic-317')
    expect(review).toMatchObject({ workKind: 'review', authorModel: 'claude-sonnet-5-5', class: 'review' })

    // The scratch run is stopped by its control file; ask what a dispatching run would start.
    const start = decide({ ...result.state, phase: 'dispatching', stopped: null }, instant(Date.now())).commands
      .find((command) => command.kind === 'start-task' && String(command.task) === 'review-positronic-317')
    expect(start).toMatchObject({ routing: { workKind: 'review', model: 'claude-opus-5-5' } })
  }, 30_000)

  it('files the review before it consumes the sentinel', async () => {
    const onDiskAtSeen: boolean[] = []
    const result = await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }], {
      ticks: 1,
      beforeTick: (log, folder) => {
        const append = log.append.bind(log)
        log.append = async (draft: never) => {
          // The moment the sentinel is consumed, the review row must already be a file.
          if ((draft as { kind?: string }).kind === 'sentinel.seen') {
            onDiskAtSeen.push(await exists(join(folder, 'queue', 'night', 'review-positronic-317.json')))
          }
          return append(draft)
        }
      },
    })

    expect(onDiskAtSeen).toEqual([true])
    expect(result.laneFiles).toEqual(['review-positronic-317.json'])
    expect(seenTasks(result.events)).toEqual(['code-row'])
  }, 30_000)
})

describe('the default path is unchanged', () => {
  it('a code sentinel naming no PR is seen as before and files nothing', async () => {
    const result = await night([{ id: 'code-row', model: 'claude-sonnet-5-5' }])

    expect(faults(result.events)).toEqual([])
    expect(seenTasks(result.events)).toEqual(['code-row'])
    expect(result.laneFiles).toEqual([])
    expect(result.state.queue.map((task) => String(task.id))).toEqual(['code-row'])
  }, 30_000)

  it('a research sentinel naming a PR files nothing', async () => {
    const result = await night([{ id: 'study-row', model: 'claude-sonnet-5-5', class: 'research', pr: PR }])

    expect(faults(result.events)).toEqual([])
    expect(seenTasks(result.events)).toEqual(['study-row'])
    expect(result.laneFiles).toEqual([])
  }, 30_000)
})

describe('a PR gets one review', () => {
  it('two code sentinels naming one PR file one review', async () => {
    const result = await night([
      { id: 'code-row', model: 'claude-sonnet-5-5', pr: PR },
      { id: 'code-fixup', model: 'claude-haiku-5-5', pr: `${PR}/` },
    ])

    expect(faults(result.events)).toEqual([])
    expect(seenTasks(result.events).sort()).toEqual(['code-fixup', 'code-row'])
    expect(result.laneFiles).toEqual(['review-positronic-317.json'])
    expect(result.state.queue.filter((task) => task.workKind === 'review').map((task) => String(task.id)))
      .toEqual(['review-positronic-317'])
  }, 30_000)

  it('a daemon that dies between filing and logging the sentinel files no second review', async () => {
    const result = await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }], {
      ticks: 3,
      beforeTick: (log) => {
        const append = log.append.bind(log)
        let dieOnce = true
        log.append = (draft: never) => {
          if (dieOnce && (draft as { kind?: string }).kind === 'sentinel.seen') {
            dieOnce = false
            return Promise.reject(new Error('ENOSPC: the log would not take the line'))
          }
          return append(draft)
        }
      },
    })

    expect(result.deaths).toBe(1)
    expect(seenTasks(result.events)).toEqual(['code-row'])
    expect(result.laneFiles).toEqual(['review-positronic-317.json'])
    expect(result.state.queue.filter((task) => task.workKind === 'review')).toHaveLength(1)
  }, 30_000)

  it('a daemon that dies just after logging the sentinel has already filed the review', async () => {
    const result = await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }], {
      ticks: 3,
      beforeTick: (log) => {
        const append = log.append.bind(log)
        let dieOnce = true
        log.append = async (draft: never) => {
          const appended = await append(draft)
          if (dieOnce && (draft as { kind?: string }).kind === 'sentinel.seen') {
            dieOnce = false
            throw new Error('killed after the sentinel line reached the log')
          }
          return appended
        }
      },
    })

    expect(result.deaths).toBe(1)
    expect(seenTasks(result.events)).toEqual(['code-row'])
    expect(result.laneFiles).toEqual(['review-positronic-317.json'])
  }, 30_000)

  it('a review row already in the queue for that PR, under another name, is the review', async () => {
    const result = await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }], {
      prepare: async (folder) => {
        await mkdir(join(folder, 'queue', 'pending'), { recursive: true })
        await writeFile(join(folder, 'queue', 'pending', 'hand-review.json'), JSON.stringify([{
          name: 'hand-review', class: 'review', brief: 'queue/briefs/hand-review.md', budget_minutes: 30,
          reviews: { task: 'earlier-row', pr: 'example-org/positronic#317' },
        }]))
      },
    })

    expect(seenTasks(result.events)).toEqual(['code-row'])
    expect(result.laneFiles).toEqual([])
  }, 30_000)
})

describe('a filed review runs in one run', () => {
  const REVIEW = 'review-positronic-317'

  /** Load the filed review, start it on the reviewer's model and write its done sentinel; one tick sees it. */
  const runTheReview = async (session: DaemonSession, instance: Instance): Promise<void> => {
    await session.readInputs()
    await finishRows(session.log, instance.instanceState, [{ id: REVIEW, model: 'claude-opus-5-5' }])
    await session.readInputs()
  }

  it('a later run does not load a review that already ran', async () => {
    const later: { loaded?: string[]; archived?: boolean } = {}
    const result = await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }], {
      afterTicks: runTheReview,
      nextRun: async (instance) => {
        const session = await instance.bootRun('review-once-later')
        try {
          await session.readInputs()
          const events = (await session.log.events()) as unknown as Events
          later.loaded = kinds(events, 'queue.edited').map((event) => String((event['edit'] as { task: { id: string } }).task.id))
          later.archived = await exists(join(instance.folder, 'queue', 'archive', `${REVIEW}.json`))
        } finally {
          await session.close()
        }
      },
    })

    expect(faults(result.events)).toEqual([])
    expect(later.loaded).not.toContain(REVIEW)
    expect(seenTasks(result.events)).toEqual(['code-row', REVIEW])
    expect(result.laneFiles).toEqual([])
    expect(later.archived).toBe(true)
  }, 60_000)

  it('a later run still loads a review the run that filed it never ran', async () => {
    const later: { loaded?: string[] } = {}
    await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }], {
      nextRun: async (instance) => {
        const session = await instance.bootRun('review-once-later')
        try {
          await session.readInputs()
          const events = (await session.log.events()) as unknown as Events
          later.loaded = kinds(events, 'queue.edited').map((event) => String((event['edit'] as { task: { id: string } }).task.id))
        } finally {
          await session.close()
        }
      },
    })

    expect(later.loaded).toContain(REVIEW)
  }, 60_000)
})

describe('a review that cannot be filed', () => {
  it('raises the sentinel as unreadable and leaves it for the next tick', async () => {
    const result = await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }], {
      // A file where the briefs folder belongs: the filing cannot write its brief.
      prepare: async (folder) => {
        await mkdir(join(folder, 'queue'), { recursive: true })
        await writeFile(join(folder, 'queue', 'briefs'), 'not a folder\n')
      },
    })

    expect(faults(result.events).map((event) => (event['fault'] as { kind: string; task: string })))
      .toEqual([expect.objectContaining({ kind: 'sentinel-unreadable', task: 'code-row' })])
    expect(seenTasks(result.events)).toEqual([])
    expect(result.laneFiles).toEqual([])
  }, 30_000)
})

describe('a review that cannot be ranked is not filed', () => {
  it.each([
    ['the author is the top tier', 'claude-opus-5-5', TIERS],
    ['the author started on the CLI default', null, TIERS],
    ['no review tier list is configured', 'claude-sonnet-5-5', null],
  ] as const)('files nothing when %s, and still sees the sentinel', async (_name, model, tiers) => {
    const result = await night([{ id: 'code-row', model, pr: PR }], { tiers })

    expect(faults(result.events)).toEqual([])
    expect(seenTasks(result.events)).toEqual(['code-row'])
    expect(result.laneFiles).toEqual([])
  }, 30_000)
})

describe('the filed row', () => {
  it('names the PR, the author and a brief the reviewer can read', async () => {
    const seen: { row?: unknown; brief?: string } = {}
    await night([{ id: 'code-row', model: 'claude-sonnet-5-5', pr: PR }], {
      ticks: 1,
      inspect: async (folder) => {
        seen.row = JSON.parse(await readFile(join(folder, 'queue', 'night', 'review-positronic-317.json'), 'utf8')) as unknown
        seen.brief = await readFile(join(folder, 'queue', 'briefs', 'review-positronic-317.md'), 'utf8')
      },
    })

    expect(seen.row).toEqual([expect.objectContaining({
      name: 'review-positronic-317',
      class: 'review',
      work_kind: 'review',
      author_model: 'claude-sonnet-5-5',
      brief: 'queue/briefs/review-positronic-317.md',
      reviews: { task: 'code-row', pr: PR },
    })])
    expect(seen.brief).toContain(PR)
    expect(seen.brief).toContain('claude-sonnet-5-5')
  }, 30_000)
})

const codeRow = (id: string) => ({
  id: taskId(id), budget: dollars(1), minutes: mins(5), lock: null, brief: 'b', cwd: absPath('/work/positronic'), class: 'code',
})

describe('fileReviewOnce', () => {
  it('files two for one PR as one row: the second call answers with the first', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'positronic-review-once-unit-'))
    try {
      const first = await fileReviewOnce({ folder, lane: 'night', task: codeRow('code-row'), pr: PR, authorModel: 'claude-sonnet-5-5', tiers: TIERS })
      const second = await fileReviewOnce({ folder, lane: 'night', task: codeRow('code-fixup'), pr: 'Example-Org/Positronic#317', authorModel: 'claude-haiku-5-5', tiers: TIERS })

      expect(first).toMatchObject({ kind: 'filed', name: 'review-positronic-317' })
      expect(second).toEqual({ kind: 'already', path: join(folder, 'queue', 'night', 'review-positronic-317.json') })
      expect(await readdir(join(folder, 'queue', 'night'))).toEqual(['review-positronic-317.json'])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('files two racing for one PR as one row', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'positronic-review-once-unit-'))
    try {
      const filings = await Promise.all(['a', 'b', 'c', 'd'].map(async (id) =>
        fileReviewOnce({ folder, lane: 'night', task: codeRow(id), pr: PR, authorModel: 'claude-sonnet-5-5', tiers: TIERS })))

      expect(filings.filter((filing) => filing.kind === 'filed')).toHaveLength(1)
      expect(await readdir(join(folder, 'queue', 'night'))).toEqual(['review-positronic-317.json'])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('gives another PR that wants the same readable name the hashed one', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'positronic-review-once-unit-'))
    try {
      await fileReviewOnce({ folder, lane: 'night', task: codeRow('a'), pr: PR, authorModel: 'claude-sonnet-5-5', tiers: TIERS })
      const other = await fileReviewOnce({ folder, lane: 'night', task: codeRow('b'), pr: 'https://github.com/someone-else/positronic/pull/317', authorModel: 'claude-sonnet-5-5', tiers: TIERS })

      expect(other).toMatchObject({ kind: 'filed' })
      expect(other.kind === 'filed' ? other.name : '').toMatch(/^review-[0-9a-f]{8}-317$/)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('reads one PR in its written forms, and fits a long repo name into a row name', () => {
    expect(canonicalPr(`${PR}/files?w=1`)).toBe('example-org/positronic#317')
    expect(canonicalPr('example-org/positronic#317')).toBe('example-org/positronic#317')
    const [readable] = reviewNamesFor('https://github.com/o/a-very-long-repository-name-indeed/pull/12345')
    expect(readable).toMatch(/^review-a-very-long[a-z-]*-12345$/)
    expect(readable!.length).toBeLessThanOrEqual(32)
    expect(reviewNamesFor('not a link')).toEqual([expect.stringMatching(/^review-[0-9a-f]{8}$/)])
  })
})

describe('retireReviewBeforeSeen', () => {
  it('archives a finished review, and its PR still has its one review', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'positronic-review-once-unit-'))
    try {
      await fileReviewOnce({ folder, lane: 'night', task: codeRow('code-row'), pr: PR, authorModel: 'claude-sonnet-5-5', tiers: TIERS })
      const review = { ...codeRow('review-positronic-317'), class: 'review', workKind: 'review' as const }
      const state = { lane: 'night' } as unknown as RunState
      await retireReviewBeforeSeen(folder, state, review)
      // A second finish is a successor's retry: nothing is left to move.
      await retireReviewBeforeSeen(folder, state, review)
      const again = await fileReviewOnce({ folder, lane: 'night', task: codeRow('code-fixup'), pr: PR, authorModel: 'claude-haiku-5-5', tiers: TIERS })

      expect(await readdir(join(folder, 'queue', 'night'))).toEqual([])
      expect(await readdir(join(folder, 'queue', 'archive'))).toEqual(['review-positronic-317.json'])
      expect(again).toEqual({ kind: 'already', path: join(folder, 'queue', 'archive', 'review-positronic-317.json') })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('archives no file that is not the finished review\'s own row', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'positronic-review-once-unit-'))
    try {
      await mkdir(join(folder, 'queue', 'night'), { recursive: true })
      const shared = join(folder, 'queue', 'night', 'review-x.json')
      await writeFile(shared, JSON.stringify([
        { name: 'review-x', class: 'review', reviews: { task: 't', pr: PR } },
        { name: 'other-row', class: 'code' },
      ]))
      await writeFile(join(folder, 'queue', 'night', 'code-row.json'), JSON.stringify([{ name: 'code-row', class: 'code' }]))
      const state = { lane: 'night' } as unknown as RunState
      await retireReviewBeforeSeen(folder, state, codeRow('review-x'))
      await retireReviewBeforeSeen(folder, state, codeRow('code-row'))

      expect((await readdir(join(folder, 'queue', 'night'))).sort()).toEqual(['code-row.json', 'review-x.json'])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})
