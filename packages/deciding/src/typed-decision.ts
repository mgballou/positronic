/** A typed-decision seam for observations that may later use a model. */

import type { Event } from './event.js'

export type NoulQuestion = {
  readonly kind: 'noul'
  readonly id: 'blocked-needs-person'
  readonly prompt: 'Does this blocked pane need a person to answer it?'
}

export const BLOCKED_NEEDS_PERSON: NoulQuestion = {
  kind: 'noul',
  id: 'blocked-needs-person',
  prompt: 'Does this blocked pane need a person to answer it?',
}

export type NoulAnswer = {
  readonly kind: 'noul'
  readonly value: boolean
  readonly probability: number
}

export type BlockObservation = {
  readonly task: string
  readonly pane: string
  readonly block: 'choice' | 'refusal' | 'unreadable'
  readonly text: string
  readonly options: number | null
}

export interface TypedDecisionAnswerer {
  answer(question: NoulQuestion, observation: BlockObservation): NoulAnswer
}

export type ShadowDecision = {
  readonly observation: BlockObservation
  readonly primary: NoulAnswer
  readonly shadow: NoulAnswer | null
}

export type ShadowReport = {
  readonly consultations: number
  readonly agreements: number
  readonly disagreements: number
  readonly shadowNoWhenPrimaryYes: number
}

export function shadowReport(events: readonly Event[]): ShadowReport {
  let consultations = 0
  let agreements = 0
  let disagreements = 0
  let shadowNoWhenPrimaryYes = 0

  for (const event of events) {
    if (event.kind !== 'decision.shadowed') continue
    consultations += 1
    if (event.shadow === null) continue
    if (event.primary.value === event.shadow.value) agreements += 1
    else disagreements += 1
    if (event.primary.value && !event.shadow.value) shadowNoWhenPrimaryYes += 1
  }

  return { consultations, agreements, disagreements, shadowNoWhenPrimaryYes }
}
