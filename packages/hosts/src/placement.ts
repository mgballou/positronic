/** What one memory read of a host said. Only `ok` carries a figure a start may use. */
export type MemoryReading =
  | { readonly kind: 'ok'; readonly freeMiB: number }
  | { readonly kind: 'pressure'; readonly freeMiB: number; readonly level: 'warn' | 'critical' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'unreachable' }

export type Candidate = {
  readonly name: string
  readonly local: boolean
  readonly reading: MemoryReading
  /** Agents Positronic already runs there. */
  readonly agents: number
  readonly reserveMiB: number
  readonly agentNeedMiB: number
  readonly maxAgents: number
  /** Why this row cannot run on this host at all; absent when it can. */
  readonly ineligible?: string
}

export type Refusal = { readonly host: string; readonly why: string }

export type Placement =
  | { readonly kind: 'place'; readonly host: string; readonly refusals: readonly Refusal[] }
  | { readonly kind: 'wait'; readonly why: string; readonly refusals: readonly Refusal[] }

/**
 * Why the host cannot take one more agent now, or null when it can. The text
 * carries no figures, so a hold reason stays the same while only the numbers move.
 */
export function refusalFor(host: Candidate): string | null {
  if (host.ineligible !== undefined) return host.ineligible
  if (host.agents >= host.maxAgents) return 'at maxAgents'
  switch (host.reading.kind) {
    case 'unreachable': return 'unreachable'
    case 'unreadable': return 'memory reading is unreadable'
    case 'pressure': return `memory pressure is ${host.reading.level}`
    case 'ok':
      return host.reading.freeMiB - host.agentNeedMiB >= host.reserveMiB ? null : 'not enough free memory'
  }
}

const freeAfter = (host: Candidate): number =>
  host.reading.kind === 'ok' ? host.reading.freeMiB - host.agentNeedMiB : Number.NEGATIVE_INFINITY

/**
 * Pick the host for one start. A pinned row takes its host or waits. An unpinned
 * row takes the fitting host with the most memory free after the start; on a tie
 * the local host wins, then the earlier one in the config.
 */
export function placeStart(candidates: readonly Candidate[], pin?: string): Placement {
  const refusals = candidates.flatMap((host) => {
    const why = refusalFor(host)
    return why === null ? [] : [{ host: host.name, why }]
  })
  if (pin !== undefined) {
    const pinned = candidates.find((host) => host.name === pin)
    if (pinned === undefined) return { kind: 'wait', why: `pinned to ${pin}, which is not a configured host`, refusals }
    const why = refusalFor(pinned)
    return why === null
      ? { kind: 'place', host: pin, refusals }
      : { kind: 'wait', why: `pinned to ${pin}: ${why}`, refusals }
  }
  const best = candidates
    .filter((host) => refusalFor(host) === null)
    .reduce<Candidate | null>((held, host) => {
      if (held === null || freeAfter(host) > freeAfter(held)) return host
      return freeAfter(host) === freeAfter(held) && host.local && !held.local ? host : held
    }, null)
  if (best !== null) return { kind: 'place', host: best.name, refusals }
  const why = refusals.map((refusal) => `${refusal.host}: ${refusal.why}`).join('; ')
  return { kind: 'wait', why: `no host fits (${why})`, refusals }
}
