import { z } from 'zod'
import { CapsExceptionSchema, ScheduledQueueSchema, WeeklyScheduleSchema } from '../../records/src/index.js'
import { recordFile } from './repository.js'

export const OccurrenceSchema = z.strictObject({
  key: z.string(), title: z.string(), start: z.number(), end: z.number(), workTypes: z.array(z.string()),
  capsException: CapsExceptionSchema.optional(),
})
const TimersSchema = z.strictObject({
  gpu: z.record(z.string(), z.number()), idleMemory: z.number().optional(), load: z.number().optional(),
  pressure: z.number().optional(), unreadable: z.number().optional(),
})
export const WeeklyStateSchema = z.strictObject({
  version: z.literal(1),
  rows: ScheduledQueueSchema.shape.rows,
  finished: z.array(z.string()).default([]),
  running: z.array(z.strictObject({ id: z.string(), pool: z.string(), gpu: z.boolean() })).default([]),
  panes: z.array(z.strictObject({ pane: z.string(), row: z.string(), run: z.string(), cwd: z.string().nullable(), since: z.number(), finished: z.boolean(), closed: z.boolean() })).default([]),
  refusals: z.array(z.strictObject({ key: z.string(), row: z.string().nullable(), reason: z.string(), at: z.number(), active: z.boolean(), notified: z.boolean(), notifyAfter: z.number(), alertId: z.string().uuid().optional() })).default([]),
  runs: z.array(z.strictObject({
    occurrence: OccurrenceSchema, ended: z.boolean(), closed: z.boolean(), stopped: z.string().nullable(),
    timers: TimersSchema, loaded: z.array(z.string()), cleaned: z.array(z.string()),
    notified: z.boolean(), offloaded: z.boolean(),
    alert: z.string().nullable().default(null), alertId: z.string().uuid().optional(), notifyAfter: z.number().default(0),
    diskChecked: z.boolean().default(false),
    diskPath: z.string().nullable().default(null),
  })),
  history: z.array(z.strictObject({
    at: z.number(), run: z.string(), row: z.string().nullable(),
    action: z.enum(['started', 'requeued', 'wait', 'skip', 'rollover', 'ended', 'stopped', 'offload', 'cleanup', 'kept-pane', 'ping', 'rejected']),
    reason: z.string(), until: z.number().nullable(), target: z.string().nullable(),
  })),
})
export type Occurrence = z.infer<typeof OccurrenceSchema>
export type WeeklyState = z.infer<typeof WeeklyStateSchema>
export type ScheduledRun = WeeklyState['runs'][number]
export type ScheduleEvent = WeeklyState['history'][number]
export const weeklyTemplateFile = recordFile(WeeklyScheduleSchema)
export const weeklyQueueFile = recordFile(ScheduledQueueSchema)
// Row validation is independent, so one malformed row cannot reject the whole planner file.
export const weeklyPlannerFile = recordFile(z.strictObject({ rows: z.array(z.unknown()) }))
export const weeklyStateFile = recordFile(WeeklyStateSchema)
