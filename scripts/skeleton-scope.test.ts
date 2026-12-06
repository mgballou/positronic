import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test('lint rejects author project and recall roots in skeleton scripts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-scope-lint-'))
  try {
    for (const path of ['~/projects', '~/.memex/default']) {
      await writeFile(join(root, 'collect.py'), `root = '${path}'`)
      const output = execFileSync('node', ['--input-type=module', '-e', `import { checkSkeletonScope } from './scripts/check-skeleton-scope.mjs'; console.log((await checkSkeletonScope(${JSON.stringify(root)})).length)`], { encoding: 'utf8', timeout: 10000 })
      expect(output.trim()).toBe('1')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
