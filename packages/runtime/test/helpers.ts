import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach } from 'vitest'

/** A fresh folder per test, removed after it. */
export const useRoot = (): { readonly root: string } => {
  const box = { root: '' }
  beforeEach(async () => {
    box.root = await mkdtemp(join(tmpdir(), 'positronic-runtime-'))
  })
  afterEach(async () => {
    await rm(box.root, { recursive: true, force: true })
  })
  return box
}
