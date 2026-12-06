export type Caps = { readonly total: number; readonly pools: Readonly<Record<string, number>> }
export type CapException = { readonly total?: number | undefined; readonly pools?: Readonly<Record<string, number>> | undefined; readonly reason: string }
export type ActiveSeat = { readonly pool: string; readonly lock: string | null; readonly cwd?: string | null | undefined; readonly resource?: 'heavy-local' | undefined }

export function effectiveCaps(base: Caps, run?: CapException, row?: CapException): Caps {
  return { total: row?.total ?? run?.total ?? base.total, pools: { ...base.pools, ...run?.pools, ...row?.pools } }
}

/** The caller reserves each admitted seat before considering another row. */
export function schedulerCapacity(caps: Caps, active: readonly ActiveSeat[], row: ActiveSeat): string | null {
  if (row.resource === 'heavy-local' && active.some(seat => seat.resource === 'heavy-local')) return 'resource-busy:heavy-local'
  if (active.length >= caps.total) return 'total-cap'
  const limit = caps.pools[row.pool]
  if (limit === undefined) return 'pool-not-configured'
  if (active.filter(seat => seat.pool === row.pool).length >= limit) return 'pool-cap'
  if (row.lock !== null && active.some(seat => seat.lock === row.lock)) return 'row-lock'
  if (row.cwd != null && active.some(seat => seat.cwd === row.cwd)) return 'working-directory-busy'
  return null
}
