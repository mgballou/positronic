import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { checkBrief, whyNotAnAgentName } from '@positronic/deciding'
import { describe, expect, it } from 'vitest'

import { RecordRefused, fileProposal, proposalSlug, readText } from '../src/index.js'
import { useRoot } from './helpers.js'

const box = useRoot()

/**
 * The rows a filed row file holds, or null when there is none. That the daemon's
 * queue loader reads and starts the row is proved in
 * `apps/daemon/test/file-proposal.test.ts`.
 */
const rowsAt = async (path: string): Promise<Array<Record<string, unknown>> | null> => {
  const text = await readText(path)
  return text === null ? null : JSON.parse(text) as Array<Record<string, unknown>>
}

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
  it('files one row in the queue loader\'s shape and a brief that passes checkBrief', async () => {
    const cwd = join(box.root, 'positronic')
    await mkdir(cwd, { recursive: true })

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
      class: 'code',
      workKind: 'code',
      pools: ['claude'],
      fragments: ['pull-request'],
    })

    expect(result.filed).toBe(true)
    expect(whyNotAnAgentName(result.name)).toBeNull()
    expect(result.rowPath).toBe(join(box.root, 'queue', 'noon', `${result.name}.json`))
    expect(result.briefPath).toBe(join(box.root, 'queue', 'briefs', `${result.name}.md`))
    expect(await rowsAt(result.rowPath)).toEqual([{
      name: result.name,
      brief: `queue/briefs/${result.name}.md`,
      cwd,
      lock: 'positronic',
      budget_minutes: 45,
      cost_budget: 4.5,
      plan_minutes: 20,
      project: 'positronic',
      class: 'code',
      work_kind: 'code',
      pools: ['claude'],
      fragments: ['pull-request'],
    }])

    const briefOnDisk = await readFile(result.briefPath, 'utf8')
    expect(briefOnDisk).not.toContain('$')
    expect(checkBrief(briefOnDisk).ok).toBe(true)
  })
})

describe('fileProposal once-only filing', () => {
  it('keeps the first filing when the same name is filed twice', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })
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
    // A different brief under the same name is a clash, and returns no row of its own.
    expect(second).toEqual({ filed: false, name: first.name, rowPath: first.rowPath, briefPath: first.briefPath, why: 'name-taken' })

    const rows = await rowsAt(first.rowPath)
    expect(rows).toHaveLength(1)
    expect(rows?.[0]).toMatchObject({ name: 'fix-duplicate-filing', cost_budget: 3, budget_minutes: 25 })
    expect(await readFile(first.briefPath, 'utf8')).toContain('First brief')
  })
})

describe('fileProposal refilings and name clashes', () => {
  it('says a refiling of the same brief was filed before', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })
    const input = { folder: box.root, lane: 'noon', name: 'Refile Me', brief: validBrief('Refile me'), cwd }

    expect((await fileProposal(input)).filed).toBe(true)
    expect(await fileProposal({ ...input, budget: 9 })).toMatchObject({ filed: false, why: 'filed-before' })
    expect((await rowsAt(join(box.root, 'queue', 'noon', 'refile-me.json')))?.[0]).toMatchObject({ cost_budget: 6 })
  })

  it.each(['main', 'pending', 'archive'])('recognizes a row in %s before filing in another lane', async (lane) => {
    const input = {
      folder: box.root, lane: lane === 'archive' ? 'main' : lane, name: 'One row', brief: validBrief(), cwd: box.root,
    }
    const first = await fileProposal(input)
    expect(first.filed).toBe(true)
    const rowPath = join(box.root, 'queue', lane, 'one-row.json')
    if (lane === 'archive') {
      await mkdir(join(box.root, 'queue', lane))
      await rename(first.rowPath, rowPath)
    }

    const retry = { ...input, lane: 'night' }
    await expect(fileProposal(retry)).resolves.toMatchObject({ filed: false, why: 'filed-before', rowPath })
    await expect(fileProposal({ ...retry, brief: validBrief('Different') })).resolves.toMatchObject({
      filed: false, why: 'name-taken', rowPath,
    })
    expect(await readText(join(box.root, 'queue', 'night', 'one-row.json'))).toBeNull()
  })

  it('does not supply a missing brief to a row in another lane', async () => {
    const lane = join(box.root, 'queue', 'night')
    await mkdir(lane, { recursive: true })
    await writeFile(join(lane, 'taken.json'), '[]')

    const result = await fileProposal({
      folder: box.root, lane: 'main', name: 'taken', brief: validBrief(), cwd: box.root,
    })

    expect(result).toMatchObject({ filed: false, why: 'name-taken' })
    expect(await readText(result.briefPath)).toBeNull()
  })

  it('tells two titles that slug to one name apart from a refiling', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })
    const stem = 'Repair the overnight lane queue reader'
    expect(proposalSlug(`${stem} for alpha`)).toBe(proposalSlug(`${stem} for beta`))

    const alpha = await fileProposal({ folder: box.root, lane: 'noon', name: `${stem} for alpha`, brief: validBrief('Alpha'), cwd })
    const beta = await fileProposal({ folder: box.root, lane: 'noon', name: `${stem} for beta`, brief: validBrief('Beta'), cwd })

    expect(alpha.filed).toBe(true)
    expect(beta).toMatchObject({ filed: false, why: 'name-taken' })
    expect(await readFile(alpha.briefPath, 'utf8')).toContain('Alpha')
  })

  it('writes no row over a different brief left by an earlier filing that stopped before its row', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(join(box.root, 'queue', 'briefs'), { recursive: true })
    await mkdir(cwd, { recursive: true })
    await writeFile(join(box.root, 'queue', 'briefs', 'half-filed.md'), validBrief('Old brief'))

    const result = await fileProposal({ folder: box.root, lane: 'noon', name: 'half-filed', brief: validBrief('New brief'), cwd })

    expect(result).toMatchObject({ filed: false, why: 'name-taken' })
    expect(await rowsAt(join(box.root, 'queue', 'noon', 'half-filed.json'))).toBeNull()
    expect(await readFile(result.briefPath, 'utf8')).toContain('Old brief')
  })

  it('finishes a filing whose own brief an earlier attempt left without a row', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(join(box.root, 'queue', 'briefs'), { recursive: true })
    await mkdir(cwd, { recursive: true })
    await writeFile(join(box.root, 'queue', 'briefs', 'half-filed.md'), validBrief('Same brief'))

    const result = await fileProposal({ folder: box.root, lane: 'noon', name: 'half-filed', brief: validBrief('Same brief'), cwd })

    expect(result.filed).toBe(true)
    expect(await rowsAt(result.rowPath)).toHaveLength(1)
  })

})

describe('fileProposal defaults', () => {
  it('populates default budget and minutes when omitted', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })
    const result = await fileProposal({
      folder: box.root,
      lane: 'noon',
      name: 'default-admission-row',
      brief: validBrief('Default row'),
      cwd,
    })

    expect(result.filed).toBe(true)
    const rows = await rowsAt(result.rowPath)
    expect(rows?.[0]?.['cost_budget']).toBeGreaterThan(0)
    expect(rows?.[0]?.['budget_minutes']).toBeGreaterThan(0)
  })
})

describe('fileProposal validation', () => {
  it('refuses a brief that fails checkBrief, such as one naming a budget or dollar amount, without writing files', async () => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })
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

    expect(await rowsAt(join(box.root, 'queue', 'noon', 'bad-budget-brief.json'))).toBeNull()
    await expect(readFile(join(box.root, 'queue', 'briefs', 'bad-budget-brief.md'), 'utf8')).rejects.toThrow()
  })

  it('refuses rows that fail queueRowLoadWhy or lane rules without writing files', async () => {
    const cwd = join(box.root, 'alpha')
    await mkdir(cwd, { recursive: true })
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

    expect(await rowsAt(join(box.root, 'queue', 'noon', 'wrong-lock.json'))).toBeNull()
    expect(await rowsAt(join(box.root, 'queue', 'noon', 'wrong-project.json'))).toBeNull()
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

  it.each(['../escape', 'briefs', 'archive'])('refuses lane %s before writing anything', async (lane) => {
    const cwd = join(box.root, 'repo')
    await mkdir(cwd, { recursive: true })

    await expect(fileProposal({
      folder: box.root,
      lane,
      name: 'valid-name',
      brief: validBrief('Valid row'),
      cwd,
    })).rejects.toBeInstanceOf(RecordRefused)
    expect(await readText(join(box.root, 'queue', 'briefs', 'valid-name.md'))).toBeNull()
  })
})

describe('fileProposal lock rule', () => {
  it('takes any lock on a row outside agentRepo, as the queue loader does', async () => {
    const input = { folder: box.root, lane: 'noon', brief: validBrief(), lock: 'beta', agentRepo: box.root }

    await expect(fileProposal({ ...input, name: 'worktree-lock', cwd: join(box.root, 'alpha') })).resolves.toMatchObject({ filed: true })
    await expect(fileProposal({ ...input, name: 'home-lock', cwd: box.root })).rejects.toBeInstanceOf(RecordRefused)
  })
})
