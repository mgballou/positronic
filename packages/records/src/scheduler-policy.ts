import { z } from 'zod'

const positive = z.number().finite().positive()
const cap = z.number().int().positive()
export const SchedulerCapsSchema = z.strictObject({
  total: cap.default(5),
  pools: z.record(z.string().min(1), cap).default({ claude: 2, codex: 2, agy: 1 }),
})

/** The daemon's final per-pool admission cap; an explicit run override wins, defaults fill gaps. */
export function poolAdmissionConcurrency(
  configured: number | undefined,
  runOverride: number | undefined,
  schedulerDefault: number | undefined,
): number {
  return runOverride ?? configured ?? schedulerDefault ?? Number.MAX_SAFE_INTEGER
}

/** The cap a regular lane passes to admission after bounding it by pool config. */
export function lanePoolConcurrency(configured: number | undefined, laneCap: number): number {
  return Math.min(configured ?? laneCap, laneCap)
}

export const CapsExceptionSchema = z.strictObject({
  reason: z.string().trim().min(1),
  total: cap.optional(),
  pools: z.record(z.string().min(1), cap).optional(),
}).refine(value => value.total !== undefined || value.pools !== undefined, 'exception needs a cap')

/** The sole default policy. Template values replace these, never legacy lane caps. */
export const DevicePolicySchema = z.strictObject({
  gpuWaitMs: positive.default(30 * 60_000),
  gpuMemoryBusyMB: positive.default(1024),
  gpuUtilizationPct: positive.max(100).default(10),
  memoryFreeGB: positive.default(2),
  windowsMemoryFreeGB: positive.default(1.5),
  windowsMemoryCacheMs: positive.default(60_000),
  windowsMemoryTimeoutMs: positive.default(5_000),
  memoryIdleWaitMs: positive.default(10 * 60_000),
  diskFreeGB: positive.default(40),
  loadHigh: positive.default(8),
  loadHighMs: positive.default(10 * 60_000),
  swapWindowMs: positive.default(10_000),
  swapPagesPerSecond: z.number().finite().nonnegative().default(0),
  pressureRecheckMs: positive.default(60_000),
  readingWaitMs: positive.default(60_000),
  offloadTimeoutMs: positive.default(5 * 60_000),
  idlePaneMemoryCapGB: positive.default(3),
  paneMaxAgeMs: positive.default(12 * 3600_000),
}).refine(value => value.swapWindowMs < value.readingWaitMs, 'swapWindowMs must be shorter than readingWaitMs')
export type SchedulerCaps = z.infer<typeof SchedulerCapsSchema>
export type CapsException = z.infer<typeof CapsExceptionSchema>
export type DevicePolicy = z.infer<typeof DevicePolicySchema>
