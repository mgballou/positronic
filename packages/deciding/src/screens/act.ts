/**
 * **What to do about a classified screen: answer it, hold it, leave it, or stop.**
 *
 * Nothing here waits for a person. A known answer is keys; a limit with no
 * room yet is held; a refusal is the agent's to route around; everything else
 * stops the pane with the screen attached, so the caller records it and frees
 * the slot (spec/day-14.md).
 */

import { keysToChoose } from './menu.js'
import { ruleNamed } from './rules.js'
import type { ClassifiedScreen, ScreenAction, ScreenContext } from './types.js'

const stop = (screen: ClassifiedScreen, reason: string): ScreenAction => ({
  kind: 'stop',
  reason,
  screen: screen.screen,
})

const answerFor = (screen: ClassifiedScreen): ScreenAction => {
  const answer = ruleNamed(screen.rule)?.answer ?? null
  if (answer === null) {
    return stop(screen, `${screen.harness} is at a dialog with no known answer: ${screen.detail}`)
  }
  if ('keys' in answer) return { kind: 'keys', keys: answer.keys, why: answer.why }
  const keys = keysToChoose(screen.screen, answer.choose)
  return keys === null
    ? stop(screen, `${screen.harness} ${screen.rule}: the screen has no selected row to move from`)
    : { kind: 'keys', keys, why: answer.why }
}

export const actOnScreen = (screen: ClassifiedScreen, context: ScreenContext): ScreenAction => {
  switch (screen.class) {
    case 'ready':
      return { kind: 'proceed' }
    case 'refusal':
      return { kind: 'leave', why: `${screen.detail}; the agent routes around a refusal` }
    case 'usage-limit':
      return context.room
        ? { kind: 'resume', keys: ruleNamed(screen.rule)?.release ?? [] }
        : { kind: 'hold', retryFace: screen.retryFace }
    case 'trust': {
      const what = ruleNamed(screen.rule)?.trusts === 'hooks' ? "to run a project's hooks" : 'to trust a folder'
      return stop(screen, `${screen.harness} asks ${what}; trust is granted before a start, never at the pane`)
    }
    case 'update':
    case 'dialog':
      return answerFor(screen)
    case 'unknown':
      return stop(screen, `${screen.harness}: ${screen.detail}`)
  }
}
