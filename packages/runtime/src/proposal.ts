import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { BriefCheckException } from '@positronic/deciding'
import { AGENT_NAME_MAX, checkBrief, queueRowLoadWhy, whyNotAnAgentName } from '@positronic/deciding'
import type { Lane, QueueRow, WorkKind } from '@positronic/records'
import { QueueRowSchema } from '@positronic/records'
import { z } from 'zod'

import { RecordRefused } from './errors.js'
import { createFile, readText } from './files.js'
import { laneQueueViolations } from './work-pool.js'

/** Core's default budget for a filed proposal row when the caller omits one. */
export const DEFAULT_PROPOSAL_BUDGET = 6
export const DEFAULT_PROPOSAL_MINUTES = 35

const LANE_NAME = /^[a-z][a-z0-9_-]*$/

export type ProposalRetry = {
  readonly run: string
  readonly lane: string
  readonly task: string
}

export type FileProposalInput = {
  /** Instance root holding `queue/`. */
  readonly folder: string
  /** Target lane folder under `queue/<lane>/`. */
  readonly lane: string
  /** Proposal name or title, slugged so it satisfies `whyNotAnAgentName`. */
  readonly name: string
  /** Markdown brief written to `queue/briefs/<slug>.md` when `checkBrief` passes. */
  readonly brief: string
  /** Working directory for the queued task (required by `queueRowLoadWhy`). */
  readonly cwd: string
  /**
   * The folder whose lock rule applies, as the daemon's queue loader passes the
   * instance folder: a row starting anywhere else may take any lock. Absent, a
   * lock must name the row's own folder.
   */
  readonly agentRepo?: string
  readonly briefCheck?: BriefCheckException
  readonly lanes?: readonly Lane[]
  readonly budget?: number
  readonly minutes?: number
  readonly planMinutes?: number
  readonly lock?: string | null
  readonly project?: string
  readonly class?: string
  readonly workKind?: WorkKind
  readonly authorModel?: string
  readonly agent?: QueueRow['agent']
  readonly pools?: readonly string[]
  readonly fragments?: readonly string[]
  readonly preconditions?: QueueRow['preconditions']
  /** Daemon ownership of an automatically filed retry. */
  readonly retry?: ProposalRetry
}

export type ProposalFiled =
  | {
    /** This call wrote the brief (or found its own brief there) and created `queue/<lane>/<name>.json`. */
    readonly filed: true
    readonly name: string
    readonly rowPath: string
    readonly briefPath: string
    /** The row this call filed. */
    readonly row: QueueRow
  }
  | {
    /** This call wrote no row. */
    readonly filed: false
    readonly name: string
    /** The existing row, or the requested path when only the brief conflicts. */
    readonly rowPath: string
    readonly briefPath: string
    /**
     * `filed-before`: the name's brief on disk is this brief, so the same proposal is already filed.
     * `name-taken`: the name holds a different brief (or a row with none), such as another
     * title that slugs to the same name.
     */
    readonly why: 'filed-before' | 'name-taken'
  }

/**
 * Turn a proposal title or identifier into a deterministic agent-safe slug that
 * passes `whyNotAnAgentName`. Refuses names with no alphanumeric characters.
 */
export function proposalSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
  if (cleaned === '') {
    throw new RecordRefused(name, 'proposal name cannot be slugged into a valid agent name')
  }
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `p-${cleaned}`
  let slug = prefixed
  if (slug.length > AGENT_NAME_MAX) {
    const cut = slug.slice(0, AGENT_NAME_MAX)
    const separator = Math.max(cut.lastIndexOf('-'), cut.lastIndexOf('_'))
    const trimmed = separator > AGENT_NAME_MAX / 2 ? cut.slice(0, separator) : cut
    slug = trimmed.replace(/[-_]+$/, '')
  }
  const invalid = whyNotAnAgentName(slug)
  if (invalid !== null) throw new RecordRefused(name, invalid)
  return slug
}

function buildRow(input: FileProposalInput, id: string, brief: string): Record<string, unknown> {
  return {
    id,
    budget: input.budget ?? DEFAULT_PROPOSAL_BUDGET,
    minutes: input.minutes ?? DEFAULT_PROPOSAL_MINUTES,
    ...(input.planMinutes === undefined ? {} : { planMinutes: input.planMinutes }),
    lock: input.lock ?? null,
    ...(input.project === undefined ? {} : { project: input.project }),
    lane: input.lane,
    brief,
    cwd: input.cwd,
    ...(input.class === undefined ? {} : { class: input.class }),
    ...(input.workKind === undefined ? {} : { workKind: input.workKind }),
    ...(input.authorModel === undefined ? {} : { authorModel: input.authorModel }),
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    ...(input.pools === undefined ? {} : { pools: input.pools }),
    ...(input.fragments === undefined ? {} : { fragments: input.fragments }),
    ...(input.preconditions === undefined ? {} : { preconditions: input.preconditions }),
  }
}

/**
 * The row in the shape the daemon's lane-queue loader reads (`readQueueFolder`,
 * then `mapAdoptedRow` in the CLI), which is also the shape `fileReviewOnce`
 * writes. The task settings map back to `QueueRow`. The daemon reads retry
 * ownership separately from those settings.
 */
function loaderRow(row: QueueRow, retry?: ProposalRetry): Record<string, unknown> {
  return {
    name: row.id,
    ...(retry === undefined ? {} : { retry }),
    brief: row.brief,
    cwd: row.cwd,
    lock: row.lock,
    budget_minutes: row.minutes,
    cost_budget: row.budget,
    ...(row.planMinutes === undefined ? {} : { plan_minutes: row.planMinutes }),
    ...(row.project === undefined ? {} : { project: row.project }),
    ...(row.class === undefined ? {} : { class: row.class }),
    ...(row.workKind === undefined ? {} : { work_kind: row.workKind }),
    ...(row.authorModel === undefined ? {} : { author_model: row.authorModel }),
    ...(row.agent === undefined ? {} : { agent: row.agent }),
    ...(row.pools === undefined ? {} : { pools: row.pools }),
    ...(row.fragments === undefined ? {} : { fragments: row.fragments }),
    ...(row.preconditions === undefined ? {} : { preconditions: row.preconditions }),
  }
}

/**
 * File a proposal as a runnable lane queue row at `queue/<lane>/<name>.json`
 * and its Markdown brief at `queue/briefs/<name>.md`. The row file is a list
 * holding one row in the shape the daemon's lane-queue loader reads, so the
 * lane's next queue read adds it. Validates the brief with `checkBrief`, the
 * row with `QueueRowSchema` and `queueRowLoadWhy`, and optional lane rules
 * before touching disk.
 *
 * Writes the brief first, so a row on disk never names a missing brief, and
 * both with `createFile`, so a filing never replaces another. A name whose row
 * already exists, or whose brief on disk is not this brief, files nothing and
 * says which (`filed-before` or `name-taken`). Callers filing the same name
 * into different lanes must serialize those calls: the scan and row creation
 * are separate operations.
 */
export async function fileProposal(input: FileProposalInput): Promise<ProposalFiled> {
  if (!LANE_NAME.test(input.lane) || input.lane === 'briefs' || input.lane === 'archive') {
    throw new RecordRefused(
      join(input.folder, 'queue', input.lane),
      `invalid lane name ${JSON.stringify(input.lane)}`,
    )
  }

  const name = proposalSlug(input.name)
  const briefRelative = `queue/briefs/${name}.md`
  const briefPath = join(input.folder, briefRelative)
  const queue = join(input.folder, 'queue')
  const rowPath = join(queue, input.lane, `${name}.json`)

  const briefCheck = checkBrief(input.brief, input.briefCheck)
  if (!briefCheck.ok) {
    const refusals = briefCheck.refusals.map((r) => `${r.line}:${r.column} ${r.term}`).join(', ')
    throw new RecordRefused(briefPath, `brief failed check: ${refusals}`)
  }

  const parsed = QueueRowSchema.safeParse(buildRow(input, name, briefRelative))
  if (!parsed.success) throw new RecordRefused(rowPath, z.prettifyError(parsed.error))

  const loadWhy = queueRowLoadWhy(parsed.data, input.agentRepo)
  if (loadWhy !== null) throw new RecordRefused(rowPath, loadWhy)

  const lanes = input.lanes ?? [{ name: input.lane, on: true }]
  const violations = laneQueueViolations([parsed.data], lanes)
  if (violations.length > 0) throw new RecordRefused(rowPath, violations.join('; '))

  const notFiled = async (existingPath: string): Promise<ProposalFiled> => ({
    filed: false, name, rowPath: existingPath, briefPath,
    why: await readText(briefPath) === input.brief ? 'filed-before' : 'name-taken',
  })
  // Names are shared across lanes, including rows moved to pending or archive.
  // Check before writing a brief so an existing row cannot acquire ours.
  await mkdir(queue, { recursive: true })
  for (const entry of await readdir(queue, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const existingPath = join(queue, entry.name, `${name}.json`)
    if (await readText(existingPath) !== null) return notFiled(existingPath)
  }

  await Promise.all([
    mkdir(dirname(briefPath), { recursive: true }),
    mkdir(dirname(rowPath), { recursive: true }),
  ])
  // A brief left by an earlier filing is ours only when its text is this brief.
  if (!await createFile(briefPath, input.brief) && await readText(briefPath) !== input.brief) {
    return { filed: false, name, rowPath, briefPath, why: 'name-taken' }
  }
  if (!await createFile(rowPath, `${JSON.stringify([loaderRow(parsed.data, input.retry)], null, 2)}\n`)) return notFiled(rowPath)
  return { filed: true, name, rowPath, briefPath, row: parsed.data }
}
