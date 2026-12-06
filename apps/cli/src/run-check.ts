/**
 * `positronic run --check`: before a night, is each configured harness's pane
 * ready with no dialog (spec/day-14.md, test D19)?
 *
 * It reads one captured screen per harness and prints one line per harness.
 * **It starts nothing.** Starting each harness in a scratch folder and acting
 * on a live pane belong to the daemon; until it exists, a screen comes from a
 * `<harness>.txt` file in `--screens`, and a harness with no file is open.
 *
 * **A replay is not admission to a night.** Each line names the recorded
 * screen it read, a green one says live setup was not checked, and the output
 * ends by saying so: a recording from another folder, account or session reads
 * the same after the live login breaks.
 */

import { join } from 'node:path'
import { checkReadiness, type HarnessAdapterName } from '@positronic/deciding'
import { readMetadata } from '@positronic/runtime'
import type { Result } from './control.js'
import { readConfig, type Harness, type InstallConfig } from './install-config.js'

/** A screen read for a harness, and where it was read from. */
export type RecordedScreen = { readonly text: string; readonly from: string }

/** The screen a harness's pane shows, or `null` when none was read. */
export type ScreenSource = (harness: HarnessAdapterName) => Promise<RecordedScreen | null>

/** The install config says `claude`; the adapter registry says `claude-code`. */
export const adapterName = (harness: Harness): HarnessAdapterName => (harness === 'claude' ? 'claude-code' : harness)

export const screensFromDirectory = (directory: string): ScreenSource => async (harness) => {
  const from = join(directory, `${harness}.txt`)
  const text = await readMetadata([directory], from)
  return text === null ? null : { text, from }
}

const REPLAY_ONLY = 'replay only: no harness was started, so no line above checks live setup or admits a night'

/** Chat harness first, then each task harness once. */
const configured = (config: InstallConfig): HarnessAdapterName[] => [
  ...new Set([config.chat.harness, ...config.tasks.harnesses].map(adapterName)),
]

export async function runCheck(config: InstallConfig, screens: ScreenSource): Promise<Result> {
  const lines: string[] = []
  let open = 0
  let replayed = false
  for (const harness of configured(config)) {
    const screen = await screens(harness)
    const check = checkReadiness(harness, screen?.text ?? null)
    replayed ||= screen !== null
    const from = screen === null ? null : `recorded screen ${screen.from}`
    if (check.ok) lines.push(`green ${harness}: ${check.summary} (${from ?? 'no screen'}; live setup not checked)`)
    else {
      open += 1
      lines.push(`red ${harness}: ${check.summary}${from === null ? '' : ` (${from})`}; step: ${check.step ?? 'none named'}`)
    }
  }
  if (replayed) lines.push(REPLAY_ONLY)
  return { code: open === 0 ? 0 : 1, stdout: `${lines.join('\n')}\n`, stderr: '' }
}

const USAGE = 'usage: positronic run --check --folder <folder> [--screens <folder of <harness>.txt screens>]'

export async function runCheckCommand(args: string[]): Promise<Result> {
  try {
    const flag = (name: string): string | undefined => {
      const at = args.indexOf(name)
      return at < 0 ? undefined : args[at + 1]
    }
    const folder = flag('--folder')
    if (!args.includes('--check') || folder === undefined) throw new Error(USAGE)
    const directory = flag('--screens')
    const config = await readConfig(folder)
    return await runCheck(config, directory === undefined ? async () => null : screensFromDirectory(directory))
  } catch (error) {
    return { code: 1, stdout: '', stderr: `${String(error)}\n` }
  }
}
