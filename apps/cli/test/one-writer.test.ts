/**
 * Acceptance: a grep test finds no control writer outside the CLI.
 * Skills and scripts write control files only through `positronic <verb>`
 * (ADR 0022, proposal 010 rule 9).
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { findControlWriters } from './control-writers.js'

const workspace = fileURLToPath(new URL('../../..', import.meta.url))

const box = { root: '' }
beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-writers-'))
})
afterEach(async () => {
  await rm(box.root, { recursive: true, force: true })
})

const plant = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(join(box.root, path)), { recursive: true })
  await writeFile(join(box.root, path), text)
}

describe('the one control writer', () => {
  it('finds no control writer in the workspace outside apps/cli', async () => {
    expect(await findControlWriters(workspace)).toEqual([])
  })

  it.each([
    ['packages/daemon/src/stop.ts', "await repository('controlFile').create(path, record)"],
    ['packages/x/src/raw.ts', 'const file = recordFile(ControlFileSchema)'],
    ['skeleton/scripts/control.py', 'out = Path("var/control") / name'],
    ['skills/stopping/SKILL.md', 'Write `~/.local/state/positronic/<name>/control/stop.json`.'],
    ['scripts/stop.sh', 'cat > "$XDG_STATE_HOME/positronic/$NAME/control/stop.json" <<EOF'],
    ['packages/y/src/dir.ts', "const dir = join(state, name, 'control')"],
  ])('finds a writer planted at %s', async (path, text) => {
    await plant(path, `// before\n${text}\n`)
    expect(await findControlWriters(box.root)).toEqual([{ file: path, line: 2, text }])
  })

  it('leaves the CLI, tests and node_modules alone', async () => {
    const line = "await repository('controlFile').create(path, record)"
    await plant('apps/cli/src/control.ts', line)
    await plant('packages/runtime/test/repository.test.ts', line)
    await plant('packages/runtime/src/stop.test.ts', line)
    await plant('node_modules/x/index.js', line)
    expect(await findControlWriters(box.root)).toEqual([])
  })

  it('passes over a control file named only as data', async () => {
    await plant('packages/deciding/src/event.ts', "export const INBOUND_KINDS = ['recovery', 'control'] as const")
    expect(await findControlWriters(box.root)).toEqual([])
  })
})
