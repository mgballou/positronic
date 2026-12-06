import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { InstallConfig } from '../../src/install-config.js'
import { questions } from '../../src/install-config.js'

/** Two instances installed into one scratch home, as a second `init` would leave them. */
export const twoInstances = async (
  lanes = '',
): Promise<{ home: string; nova: InstallConfig; vega: InstallConfig; close: () => Promise<void> }> => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-conflicts-'))
  const make = async (name: string): Promise<InstallConfig> => {
    const answers = [name, join(home, `${name}-instance`), 'codex', '', lanes]
    return questions(async () => answers.shift()!, home)
  }
  return {
    home,
    nova: await make('nova'),
    vega: await make('vega'),
    close: () => rm(home, { recursive: true, force: true }),
  }
}
