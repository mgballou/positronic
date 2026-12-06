import { expect, it } from 'vitest'
import { ScheduledQueueSchema, WeeklyScheduleSchema } from '../../records/src/index.js'
import { occurrences } from '../src/weekly-clock.js'

const base = { version: 1, zone: 'America/New_York', workTypes: ['unity', 'code'], gpuProbe: ['gpu'], offload: ['offload'], runs: [
  { id: 'lab', title: 'Unity lab', days: [1], at: '09:00', until: '13:00', workTypes: ['unity'] },
  { id: 'code', title: 'Code', days: [1], at: '13:00', until: '17:00', workTypes: ['code'] },
] }

it('validates the editable weekly file and rejects ambiguous or unbounded entries', () => {
  expect(WeeklyScheduleSchema.parse(base).caps).toEqual({ total: 5, pools: { claude: 2, codex: 2, agy: 1 } })
  expect(WeeklyScheduleSchema.parse(base).gates).toMatchObject({ windowsMemoryFreeGB: 1.5, windowsMemoryCacheMs: 60000, windowsMemoryTimeoutMs: 5000 })
  expect(WeeklyScheduleSchema.parse(base).windowsMemoryExecutable).toBe('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')
  for (const patch of [
    { zone: 'unknown-zone' }, { extra: true }, { gates: { gpuWaitMs: 0 } },
    { gates: { windowsMemoryFreeGB: 0 } }, { gates: { windowsMemoryCacheMs: -1 } }, { gates: { windowsMemoryTimeoutMs: 0 } },
    { windowsMemoryExecutable: 'powershell.exe' },
    { runs: [{ ...base.runs[0], at: '25:00' }] },
    { runs: [{ ...base.runs[0], workTypes: ['missing'] }] },
    { runs: [base.runs[0], { ...base.runs[1], at: '12:59' }] },
    { runs: [base.runs[0], { ...base.runs[1], id: 'lab' }] },
    { runs: [{ ...base.runs[0], capsException: { total: 7 } }, base.runs[1]] },
  ]) expect(WeeklyScheduleSchema.safeParse({ ...base, ...patch }).success).toBe(false)
})

it('validates resource independently of routing class and accepts a custom absolute PowerShell path', () => {
  const row = { id: 'render', brief: 'Test', budget: 1, minutes: 1, lock: null, workType: 'unity', class: 'render', resource: 'heavy-local' }
  expect(ScheduledQueueSchema.parse({ rows: [row] }).rows[0]).toMatchObject({ class: 'render', resource: 'heavy-local' })
  expect(ScheduledQueueSchema.safeParse({ rows: [{ ...row, resource: 'heavy-lcoal' }] }).success).toBe(false)
  expect(WeeklyScheduleSchema.parse({ ...base, windowsMemoryExecutable: '/custom/PowerShell/powershell.exe' }).windowsMemoryExecutable).toBe('/custom/PowerShell/powershell.exe')
})

it('resolves wall time in the configured zone and joins adjacent windows exactly', () => {
  const windows = occurrences(WeeklyScheduleSchema.parse(base), Date.parse('2026-11-09T14:00:00Z'))
  expect(windows[0]).toMatchObject({ key: '2026-11-09-lab', start: Date.parse('2026-11-09T14:00:00Z'), end: Date.parse('2026-11-09T18:00:00Z') })
  expect(windows[1]?.start).toBe(windows[0]?.end)
})

it('detects Sunday to Monday overlap and resolves an overnight run across the week edge', () => {
  const overnight = { ...base, workTypes: ['unity'], runs: [{ ...base.runs[0], days: [0], at: '23:00', until: '02:00' }] }
  const windows = occurrences(WeeklyScheduleSchema.parse(overnight), Date.parse('2026-11-09T06:00:00Z'))
  expect(windows[0]).toMatchObject({ start: Date.parse('2026-11-09T04:00:00Z'), end: Date.parse('2026-11-09T07:00:00Z') })
  expect(WeeklyScheduleSchema.safeParse({ ...overnight, runs: [...overnight.runs, { ...base.runs[0], id: 'early', at: '01:00', until: '03:00' }] }).success).toBe(false)
})

it('skips nonexistent spring-forward boundaries and uses the first repeated fall-back time', () => {
  const dst = { ...base, workTypes: ['unity'], runs: [{ ...base.runs[0], days: [0], at: '02:30', until: '04:00' }] }
  expect(occurrences(WeeklyScheduleSchema.parse(dst), Date.parse('2026-03-08T06:00:00Z')).some(run => run.key === '2026-03-08-lab')).toBe(false)
  const fallback = { ...dst, runs: [{ ...dst.runs[0], at: '01:30', until: '03:00' }] }
  expect(occurrences(WeeklyScheduleSchema.parse(fallback), Date.parse('2026-11-01T04:00:00Z'))[0]?.start).toBe(Date.parse('2026-11-01T05:30:00Z'))
})
