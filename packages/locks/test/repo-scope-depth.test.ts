import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { listRepoLocks } from '../src/repo-scope.js'
import { machineLocks, repoIdentity } from '../src/index.js'
import { REPO_FILE, repoFolder, subFile } from '../src/layout.js'
import { deadPid, handRecord, useRoot, writeLock } from './helpers.js'

const box = useRoot()
const repoOf = (): string => repoIdentity(join(box.root, 'checkout'))
const folderOf = (): string => repoFolder(box.root, repoOf())

describe('repo lock listing', () => {
  it('treats a missing folder as having no locks', async () => {
    expect(await listRepoLocks(join(box.root, 'missing'))).toEqual([])
  })

  it('reads repo and named sub-lock files in order, ignoring other files', async () => {
    const folder = folderOf()
    const firstSub = '00000000-0000-4000-8000-000000000001'
    const secondSub = '00000000-0000-4000-8000-000000000002'
    const repo = repoOf()
    await writeLock(join(folder, subFile(secondSub)), handRecord({ kind: 'sub', repo, paths: ['z'], resource: undefined }))
    await writeLock(join(folder, 'gate.json'), handRecord({ kind: 'gate', repo, resource: undefined }))
    await writeLock(join(folder, 'sub-not-a-token.json'), 'not JSON')
    await writeLock(join(folder, subFile(firstSub)), handRecord({ kind: 'sub', repo, paths: ['a'], resource: undefined }))
    await writeLock(join(folder, REPO_FILE), handRecord({ kind: 'repo', repo, resource: undefined }))

    const listed = await listRepoLocks(folder)

    expect(listed.map(({ path }) => path)).toEqual([
      join(folder, REPO_FILE),
      join(folder, subFile(firstSub)),
      join(folder, subFile(secondSub)),
    ])
  })
})

describe('repo lock sweeping', () => {
  it('removes dead repo and sub-locks through clearDead and returns them', async () => {
    const repo = repoOf()
    const folder = folderOf()
    const deadRepo = handRecord({ kind: 'repo', repo, pid: deadPid(), resource: undefined })
    const deadSub = handRecord({ kind: 'sub', repo, paths: ['docs'], pid: deadPid(), resource: undefined })
    await writeLock(join(folder, REPO_FILE), deadRepo)
    await writeLock(join(folder, subFile(String(deadSub['token']))), deadSub)
    const locks = machineLocks({ root: box.root, instance: 'here' })

    const cleared = await locks.clearDead({ kind: 'repo', repo })

    expect(cleared.map((record) => record.token)).toEqual([deadRepo['token'], deadSub['token']])
    expect(await locks.holders({ kind: 'repo', repo })).toEqual([])
  })

  it('clears dead disjoint claims and keeps live claims when taking a sub-lock', async () => {
    const repo = repoOf()
    const folder = folderOf()
    const dead = handRecord({ kind: 'sub', repo, paths: ['docs'], pid: deadPid(), resource: undefined })
    const live = handRecord({ kind: 'sub', repo, paths: ['src'], resource: undefined })
    await writeLock(join(folder, subFile(String(dead['token']))), dead)
    await writeLock(join(folder, subFile(String(live['token']))), live)

    const result = await machineLocks({ root: box.root, instance: 'here' }).acquire({ kind: 'sub', repo, paths: ['docs'] })

    expect(result.kind).toBe('held')
    if (result.kind === 'held') expect(result.cleared.map((record) => record.token)).toEqual([dead['token']])
  })
})
