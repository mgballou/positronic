/** Shared declaration for two lanes whose Codex pool has one Sol slot. */
export const sharedCodexSolLanes = [
  { name: 'night', on: true, pool: 'codex', familyCaps: { sol: 1 } },
  { name: 'noon', on: true, pool: 'codex', familyCaps: { sol: 1 } },
] as const
