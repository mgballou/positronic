import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { BriefCheckException } from '@positronic/deciding'
import { AGENT_NAME_MAX, checkBrief, queueRowLoadWhy, whyNotAnAgentName } from '@positronic/deciding'
import type { Lane, QueueRow, WorkKind } from '@positronic/records'
import { QueueRowSchema } from '@positronic/records'
import { z } from 'zod'

import { RecordRefused } from './errors.js'
import { createFile } from './files.js'
import { laneQueueRepository, laneQueueViolations } from './work-pool.js'

/** Core's default budget for a filed proposal row when the caller omits one. */
export const DEFAULT_PROPOSAL_BUDGET = 6
export const DEFAULT_PROPOSAL_MINUTES = 35

const LANE_NAME = /^[a-z][a-z0-9_-]*$/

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
  readonly briefCheck?: BriefCheckException
  readonly lanes?: readonly Lane[]
  readonly budget?: number
  readonly minutes?: number
  readonly planMinutes?: number
  readonly lock?: string | null
  readonly project?: string
  readonly selfWork?: boolean
  readonly class?: string
  readonly workKind?: WorkKind
  readonly authorModel?: string
  readonly workType?: string
  readonly gpu?: boolean
  readonly largeOutput?: boolean
  readonly paths?: readonly string[]
  readonly resource?: 'heavy-local'
  readonly capsException?: QueueRow['capsException']
  readonly routingOverride?: QueueRow['routingOverride']
  readonly agent?: QueueRow['agent']
  readonly pools?: readonly string[]
  readonly fragments?: readonly string[]
  readonly preconditions?: QueueRow['preconditions']
}

export type ProposalFiled = {
  /** `true` when this call created `queue/<lane>/<name>.json`; `false` when an earlier filing already held it. */
  readonly filed: boolean
  readonly name: string
  readonly rowPath: string
  readonly briefPath: string
  readonly row: QueueRow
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
    ...(input.selfWork === undefined ? {} : { selfWork: input.selfWork }),
    brief,
    cwd: input.cwd,
    ...(input.class === undefined ? {} : { class: input.class }),
    ...(input.workKind === undefined ? {} : { workKind: input.workKind }),
    ...(input.authorModel === undefined ? {} : { authorModel: input.authorModel }),
    ...(input.workType === undefined ? {} : { workType: input.workType }),
    ...(input.gpu === undefined ? {} : { gpu: input.gpu }),
    ...(input.largeOutput === undefined ? {} : { largeOutput: input.largeOutput }),
    ...(input.paths === undefined ? {} : { paths: input.paths }),
    ...(input.resource === undefined ? {} : { resource: input.resource }),
    ...(input.capsException === undefined ? {} : { capsException: input.capsException }),
    ...(input.routingOverride === undefined ? {} : { routingOverride: input.routingOverride }),
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    ...(input.pools === undefined ? {} : { pools: input.pools }),
    ...(input.fragments === undefined ? {} : { fragments: input.fragments }),
    ...(input.preconditions === undefined ? {} : { preconditions: input.preconditions }),
  }
}

/**
 * File a proposal as a runnable lane queue row at `queue/<lane>/<name>.json`
 * and its Markdown brief at `queue/briefs/<name>.md`. Validates the brief with
 * `checkBrief`, the row with `QueueRowSchema` and `queueRowLoadWhy`, and
 * optional lane rules before touching disk. Uses `createFile` so filing the
 * same name twice keeps the first filing intact.
 */
export async function fileProposal(input: FileProposalInput): Promise<ProposalFiled> {
  if (!LANE_NAME.test(input.lane)) {
    throw new RecordRefused(
      join(input.folder, 'queue', input.lane),
      `invalid lane name ${JSON.stringify(input.lane)}`,
    )
  }

  const name = proposalSlug(input.name)
  const briefRelative = `queue/briefs/${name}.md`
  const briefPath = join(input.folder, briefRelative)
  const rowPath = join(input.folder, 'queue', input.lane, `${name}.json`)

  const briefCheck = checkBrief(input.brief, input.briefCheck)
  if (!briefCheck.ok) {
    const refusals = briefCheck.refusals.map((r) => `${r.line}:${r.column} ${r.term}`).join(', ')
    throw new RecordRefused(briefPath, `brief failed check: ${refusals}`)
  }

  const parsed = QueueRowSchema.safeParse(buildRow(input, name, briefRelative))
  if (!parsed.success) throw new RecordRefused(rowPath, z.prettifyError(parsed.error))

  const loadWhy = queueRowLoadWhy(parsed.data)
  if (loadWhy !== null) throw new RecordRefused(rowPath, loadWhy)

  const lanes = input.lanes ?? [{ name: input.lane, on: true }]
  const violations = laneQueueViolations([parsed.data], lanes)
  if (violations.length > 0) throw new RecordRefused(rowPath, violations.join('; '))

  await Promise.all([
    mkdir(dirname(briefPath), { recursive: true }),
    mkdir(dirname(rowPath), { recursive: true }),
  ])
  await createFile(briefPath, input.brief)
  const filed = await laneQueueRepository(lanes).create(rowPath, { rows: [parsed.data] })
  return { filed, name, rowPath, briefPath, row: parsed.data }
}
