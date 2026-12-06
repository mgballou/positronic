/**
 * **One line for `run --check`: is this harness's pane ready with no dialog?**
 *
 * The check does not answer a dialog; it names the step a person takes before
 * bed, quoting what the screen asked rather than naming a target it did not
 * show. A harness whose screen was not read is open, never ready.
 */

import type { HarnessAdapterName } from '../adapters/harness.js'
import { classifyScreen } from './classify.js'
import { ruleNamed } from './rules.js'

export type ReadinessCheck = {
  readonly harness: HarnessAdapterName
  readonly ok: boolean
  readonly summary: string
  /** What a person does before bed, or `null` when nothing is open. */
  readonly step: string | null
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

export const checkReadiness = (harness: HarnessAdapterName, screen: string | null): ReadinessCheck => {
  if (screen === null) {
    return {
      harness,
      ok: false,
      summary: 'no screen was read',
      step: 'capture its pane screen and pass it with --screens; a live start waits for the daemon',
    }
  }
  const read = classifyScreen(harness, screen)
  const open = (step: string): ReadinessCheck => ({
    harness,
    ok: false,
    summary: oneLine(`${read.class}: ${read.detail}`),
    step: oneLine(step),
  })
  switch (read.class) {
    case 'ready':
      return { harness, ok: true, summary: 'ready, no dialog', step: null }
    case 'trust': {
      const asked = read.asked === null ? '' : ` ("${read.asked}")`
      return open(
        ruleNamed(read.rule)?.trusts === 'hooks'
          ? `answer the hook-trust prompt by hand${asked}: it asks whether to run that project's hooks; then run the check again`
          : `accept the folder-trust prompt by hand${asked}, then run the check again`,
      )
    }
    case 'update':
      return open('answer the update menu by hand, then run the check again')
    case 'usage-limit':
      return open(`wait for the usage limit to reset${read.retryFace === null ? '' : ` at ${read.retryFace}`}`)
    case 'refusal':
      return open('run the refused step by hand or change the brief; a fresh pane shows no refusal')
    case 'dialog':
      return open(`answer the dialog by hand, then run the check again (${read.detail})`)
    case 'unknown':
      return open('read its pane by hand, then run the check again')
  }
}
