import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { questions } from '../../apps/cli/src/install-config.js'
import { folderTrust } from '../../apps/cli/src/trust.js'

let root = ''
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
})

describe('FM-PM-02: a task folder is trusted before its harness starts there', () => {
  it('writes a scoped Codex trust entry for the instance folder', async () => {
    root = await mkdtemp(join(tmpdir(), 'positronic-fm-pm-02-'))
    const answers = ['nova', join(root, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, root)

    await folderTrust(config, root)

    const text = await readFile(join(root, '.codex', 'config.toml'), 'utf8')
    expect(text).toContain(`[projects.${JSON.stringify(config.folder)}]`)
    expect(text).toContain('trust_level = "trusted"')
  })

  it.todo('holds an untrusted task folder at claim for every harness; live trust-dialog seam')
})
