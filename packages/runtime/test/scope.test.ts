import { mkdtemp, mkdir, writeFile, symlink, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { readScopedText, readMetadata, listScopedRepositories, scopeFromEnv } from '../src/scope.js'

test('non-default scope contains repo, recall and vault reads, including symlink escapes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-scope-'))
  try {
    const scope = { repos: [join(home, 'work-repos')], recall: join(home, 'work-index'), vault: join(home, 'work-vault') }
    for (const directory of [...scope.repos, scope.recall, scope.vault, join(home, 'outside')]) { await mkdir(directory); await writeFile(join(directory, 'value'), directory) }
    await mkdir(join(scope.repos[0]!, '.git'))
    await symlink(join(home, 'outside'), join(scope.recall, 'escape'))
    expect(await listScopedRepositories(scope)).toEqual([await realpath(scope.repos[0]!)])
    for (const key of ['repos', 'recall', 'vault'] as const) {
      const directory = key === 'repos' ? scope.repos[0]! : scope[key]
      expect(await readScopedText(scope, key, join(directory, 'value'))).toBe(directory)
      await expect(readScopedText(scope, key, join(home, 'outside/value'))).rejects.toThrow(`outside scope.${key}`)
      await expect(readScopedText(undefined, key, join(directory, 'value'))).rejects.toThrow(`scope.${key} is required`)
    }
    await expect(readScopedText(scope, 'recall', join(scope.recall, 'escape/value'))).rejects.toThrow('outside scope.recall')
    await expect(readScopedText(scope, 'recall', join(scope.recall, 'escape/not-created'))).rejects.toThrow('outside scope.recall')
    expect(() => scopeFromEnv({})).toThrow('scope.repos')
    await expect(readMetadata([], join(home, 'outside/value'))).rejects.toThrow('scope.metadata')
  } finally { await rm(home, { recursive: true, force: true }) }
})
