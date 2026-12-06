import { z } from 'zod'
import { QueueRowSchema } from './schema.js'
import { CapsExceptionSchema, DevicePolicySchema, SchedulerCapsSchema } from './scheduler-policy.js'

const word = z.string().trim().min(1)
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/)
export const clockSeconds = (value: string): number => {
  const [h = 0, m = 0, s = 0] = value.split(':').map(Number)
  return h * 3600 + m * 60 + s
}
const RunTemplateSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  title: word,
  days: z.array(z.number().int().min(0).max(6)).min(1),
  at: clock,
  until: clock,
  workTypes: z.array(word).min(1),
  capsException: CapsExceptionSchema.optional(),
})

export const WeeklyScheduleSchema = z.strictObject({
  version: z.literal(1),
  zone: word.refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return true } catch { return false } }, 'invalid IANA zone'),
  workTypes: z.array(word).min(1),
  caps: SchedulerCapsSchema.prefault({}),
  gates: DevicePolicySchema.prefault({}),
  gpuProbe: z.array(word).min(1),
  windowsMemoryExecutable: z.string().startsWith('/').default('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'),
  offload: z.array(word).min(1),
  runs: z.array(RunTemplateSchema).min(1),
}).superRefine((value, context) => {
  const intervals: { start: number; end: number }[] = []
  const ids = value.runs.map(run => run.id)
  const issue = (message: string) => context.addIssue({ code: 'custom', message })
  if (new Set(ids).size !== ids.length) issue('duplicate run id')
  if (new Set(value.workTypes).size !== value.workTypes.length) issue('duplicate work type')
  for (const run of value.runs) {
    if (new Set(run.days).size !== run.days.length) issue('duplicate run day')
    if (new Set(run.workTypes).size !== run.workTypes.length) issue('duplicate run work type')
    if (run.workTypes.some(type => !value.workTypes.includes(type))) issue('unknown run work type')
    const at = clockSeconds(run.at), until = clockSeconds(run.until)
    const span = (until - at + 86400) % 86400 || 86400
    for (const day of run.days) {
      const start = day * 86400 + at
      for (const shift of [-604800, 0, 604800]) intervals.push({ start: start + shift, end: start + shift + span })
    }
  }
  intervals.sort((a, b) => a.start - b.start)
  if (intervals.some((item, i) => i > 0 && item.start < intervals[i - 1]!.end)) issue('run windows overlap')
  for (const type of value.workTypes) if (!value.runs.some(run => run.workTypes.includes(type))) issue('work type has no scheduled run')
})

export const ScheduledQueueSchema = z.strictObject({ rows: z.array(QueueRowSchema.extend({ workType: word })) })
export type WeeklySchedule = z.infer<typeof WeeklyScheduleSchema>
export type ScheduledRow = z.infer<typeof ScheduledQueueSchema>['rows'][number]
