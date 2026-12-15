import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { Lane } from '@positronic/records'
import { QueueRowSchema } from '@positronic/records'
import { checkBrief, queueRowLoadWhy, whyNotAnAgentName } from '@positronic/deciding'
import { describe, expect, it } from 'vitest'

import { RecordRefused, fileProposal, laneQueueRepository, proposalSlug } from '../src/index.js'
import { useRoot } from './helpers.js'

const box = useRoot()

const validBrief = (title = 'Fix lock check'): string => `# ${title}

## Goal
Ensure lock checks refuse mismatched working directories.

## Check
\`\`\`sh
pnpm exec vitest run packages/runtime/test/proposal.test.ts
\`\`\`
`

describe('proposalSlug', () => {
  it('slugs free-form names into valid agent names within the 32-character limit', () => {
    const slug = proposalSlug('Fix the Broken Lock Check Across Long Proposal Names!')

    expect(whyNotAnAgentName(slug)).toBeNull()
    expect(slug.length).toBeLessThanOrEqual(32)
    expect(slug).toBe('fix-the-broken-lock-check')
  })

  it('truncates unbroken long names cleanly to 32 characters', () => {
    const slug = proposalSlug('a'.repeat(40))

    expect(whyNotAnAgentName(slug)).toBeNull()
    expect(slug).toBe('a'.repeat(32))
  })

  it('prefixes names starting with digits so they satisfy whyNotAnAgentName', () => {
    const slug = proposalSlug('123 Retry Stuck Task')

    expect(whyNotAnAgentName(slug)).toBeNull()
    expect(slug).toBe('p-123-retry-stuck-task')
  })

  it('refuses names with no alphanumeric characters', () => {
    expect(() => proposalSlug('--- !!! ---')).toThrow(RecordRefused)
  })
})

describe('fileProposal', () => {
  it('files a runnable lane row and brief that the lane-queue reader reads back with its admission values', async () => {
    const cwd = join(box.root, 'positronic')
    await mkdir(cwd, { recursive: true })
    const lane: Lane = { name: 'noon', on: true }
    const queues = laneQueueRepository([lane])

    const result = await fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'Tighten Noon Self-Improvement Gate',
      brief: validBrief('Tighten Noon Self-Improvement Gate'),
      cwd,
      budget: 4.5,
      minutes: 45,
      planMinutes: 20,
      lock: 'positronic',
      project: 'positronic',
      selfWork: true,
      class: 'code',
      workKind: 'code',
      paths: ['packages/runtime/src/proposal.ts'],
      pools: ['claude'],
      fragments: ['pull-request'],
      lanes: [lane],
    })

    expect(result.filed).toBe(true)
    expect(whyNotAnAgentName(result.name)).toBeNull()
    expect(result.rowPath).toBe(join(box.root, 'queue', 'noon', `${result.name}.json`))
    expect(result.briefPath).toBe(join(box.root, 'queue', 'briefs', `${result.name}.md`))

    const readQueue = await queues.read(result.rowPath)
    expect(readQueue).not.toBeNull()
    expect(readQueue?.rows).toHaveLength(1)

    const row = readQueue!.rows[0]!
    expect(QueueRowSchema.safeParse(row).success).toBe(true)
    expect(queueRowLoadWhy(row)).toBeNull()
    expect(row).toMatchObject({
      id: result.name,
      budget: 4.5,
      minutes: 45,
      planMinutes: 20,
      lock: 'positronic',
      project: 'positronic',
      lane: 'noon',
      selfWork: true,
      brief: `queue/briefs/${result.name}.md`,
      cwd,
      class: 'code',
      workKind: 'code',
      paths: ['packages/runtime/src/proposal.ts'],
      pools: ['claude'],
      fragments: ['pull-request'],
    })

    const briefOnDisk = await readFile(result.briefPath, 'utf8')
    expect(briefOnDisk).not.toContain('$')
    expect(checkBrief(briefOnDisk).ok).toBe(true)
  })
})

describe('fileProposal idempotency and defaults', () => {
  it('keeps the first filing when the same name is filed twice', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })
    const queues = laneQueueRepository([{ name: 'noon', on: true }])

    const first = await fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'Fix Duplicate Filing',
      brief: validBrief('First brief'),
      cwd,
      budget: 3,
      minutes: 25,
    })
    const second = await fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'fix-duplicate-filing',
      brief: validBrief('Second brief'),
      cwd,
      budget: 9,
      minutes: 90,
    })

    expect(first.filed).toBe(true)
    expect(second.filed).toBe(false)
    expect(second.rowPath).toBe(first.rowPath)

    const readQueue = await queues.read(first.rowPath)
    expect(readQueue?.rows).toHaveLength(1)
    expect(readQueue?.rows[0]).toMatchObject({
      id: 'fix-duplicate-filing',
      budget: 3,
      minutes: 25,
    })
    expect(await readFile(first.briefPath, 'utf8')).toContain('First brief')
  })

  it('populates default budget and minutes when omitted', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })
    const queues = laneQueueRepository([{ name: 'noon', on: true }])

    const result = await fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'default-admission-row',
      brief: validBrief('Default row'),
      cwd,
    })

    expect(result.filed).toBe(true)
    const readQueue = await queues.read(result.rowPath)
    expect(readQueue?.rows[0]?.budget).toBeGreaterThan(0)
    expect(readQueue?.rows[0]?.minutes).toBeGreaterThan(0)
  })
})

describe('fileProposal validation', () => {
  it('refuses a brief that fails checkBrief, such as one naming a budget or dollar amount, without writing files', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })
    const queues = laneQueueRepository([])

    await expect(fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'bad-budget-brief',
      brief: `${validBrief('Bad brief')}\nSpend at most $5 on this task.\n`,
      cwd,
    })).rejects.toBeInstanceOf(RecordRefused)

    await expect(fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'bad-word-budget',
      brief: `${validBrief('Bad brief')}\nKeep the budget small.\n`,
      cwd,
    })).rejects.toBeInstanceOf(RecordRefused)

    expect(await queues.read(join(box.root, 'queue', 'noon', 'bad-budget-brief.json'))).toBeNull()
    await expect(readFile(join(box.root, 'queue', 'briefs', 'bad-budget-brief.md'), 'utf8')).rejects.toThrow()
  })

  it('refuses rows that fail queueRowLoadWhy or lane rules without writing files', async () => {
    const cwd = join(box.root, 'alpha')
    await mkdir(cwd, { recursive: true })
    const queues = laneQueueRepository([])

    // Lock names another repo than cwd's basename -> queueRowLoadWhy refuses.
    await expect(fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'wrong-lock',
      brief: validBrief('Wrong lock'),
      cwd,
      lock: 'beta',
    })).rejects.toBeInstanceOf(RecordRefused)

    // Lane rule `only` refuses a project outside the lane.
    await expect(fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'wrong-project',
      brief: validBrief('Wrong project'),
      cwd,
      project: 'alpha',
      lanes: [{ name: 'noon', on: true, only: ['gamma'] }],
    })).rejects.toBeInstanceOf(RecordRefused)

    expect(await queues.read(join(box.root, 'queue', 'noon', 'wrong-lock.json'))).toBeNull()
    expect(await queues.read(join(box.root, 'queue', 'noon', 'wrong-project.json'))).toBeNull()
  })

  it('supports subject-is-time briefCheck exception when passed', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })

    const result = await fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'deadline-rule',
      brief: `# Deadline rule

## Goal
Fix deadline rounding in the scheduler.

## Check
\`\`\`sh
pnpm exec vitest run packages/deciding/test/window.test.ts
\`\`\`
`,
      briefCheck: { kind: 'subject-is-time', reason: 'Proposal edits deadline scheduling logic' },
      cwd,
    })

    expect(result.filed).toBe(true)
    const briefOnDisk = await readFile(result.briefPath, 'utf8')
    expect(checkBrief(briefOnDisk, { kind: 'subject-is-time', reason: 'Proposal edits deadline scheduling logic' }).ok).toBe(true)
  })

  it('refuses invalid lane names before writing anything', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })

    await expect(fileProposal({
      folder: box.root,
      lane: '../escape',
      name: 'valid-name',
      brief: validBrief('Valid row'),
      cwd,
    })).rejects.toBeInstanceOf(RecordRefused)
  })
})
