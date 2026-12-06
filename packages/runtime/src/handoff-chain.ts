/** Durable ordering for handoffs that must run one after another. */
import { randomBytes } from 'node:crypto'

import { ProducedSchema } from '@positronic/records'
import { z } from 'zod'

import { recordFile } from './repository.js'

const ChainStepSchema = z.object({
  id: z.string().regex(/^h-[a-f0-9]{12}$/),
  repo: z.string().min(1),
  ask: z.string().min(1),
  harness: z.string().min(1),
  lane: z.string().min(1).nullable(),
  model: z.string().min(1).nullable(),
  stops: z.array(z.string()),
  state: z.enum(['pending', 'starting', 'start-unconfirmed', 'running', 'paused', 'start-failed', 'finishing', 'done']),
  result: z.object({ outcome: z.string(), next: z.string().nullable(), produced: ProducedSchema.array() }).nullable(),
  error: z.string().nullable(),
})

const HandoffChainSchema = z.object({
  id: z.string().regex(/^c-[a-f0-9]{12}$/),
  status: z.enum(['running', 'paused', 'done', 'stopped']),
  current: z.number().int().min(0),
  createdAt: z.string().datetime(),
  steps: z.array(ChainStepSchema).min(1),
  finalReport: z.object({ deliveredAt: z.string().datetime().nullable(), attempts: z.number().int().min(0) }).nullable(),
})

export type HandoffChainStep = z.infer<typeof ChainStepSchema>
export type HandoffChain = z.infer<typeof HandoffChainSchema>

/** Runtime records use the same atomic, schema-checked repository as other state. */
export const handoffChainRecords = recordFile(HandoffChainSchema)

export const handoffChainId = (): string => `c-${randomBytes(6).toString('hex')}`
export const handoffChainStepId = (): string => `h-${randomBytes(6).toString('hex')}`

/** Claim one stable id per step before launching anything. */
export const newHandoffChain = (steps: readonly Omit<HandoffChainStep, 'id' | 'state' | 'result' | 'error'>[]): HandoffChain => ({
  id: handoffChainId(),
  status: 'running',
  current: 0,
  createdAt: new Date().toISOString(),
  steps: steps.map((step) => ({
    ...step,
    id: handoffChainStepId(),
    state: 'pending',
    result: null,
    error: null,
  })),
  finalReport: null,
})
