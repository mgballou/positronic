import type { WorkRecord } from '@positronic/records'

/** A work record, as the pool admits it. */
export const work = (
  id: string,
  origin: WorkRecord['origin'],
  dollars: number | null,
  integrationLane: string | null = 'night',
  harness = 'codex',
): WorkRecord => {
  const base = {
    id,
    repo: '/tmp/positronic',
    brief: `briefs/${id}.md`,
    harness,
    integrationLane,
    model: { requested: null, resolved: 'gpt', resolution: 'configured' },
    returnAddress: null,
    state: 'working',
    createdAt: '2026-10-10T01:00:00-04:00',
    cost: { dollars, tokens: null },
    sentinel: null,
  } as const
  if (origin === 'ask') return { ...base, origin, ask: { prompt: `Ask ${id}`, answer: null } }
  if (origin === 'handoff') return {
    ...base,
    origin,
    integrationLane: integrationLane ?? 'night',
    returnAddress: { role: 'chat', instance: 'day-job' },
    handoff: { sessionId: null, stops: [], completedStops: [], atStop: null, lastReply: null, failure: null, reports: [] },
  }
  return { ...base, origin }
}
