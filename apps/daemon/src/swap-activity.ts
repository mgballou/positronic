type Counters = { at: number; input: number; output: number }

function counters(text: string, at: number): Counters {
  const count = (key: string): number => {
    const match = new RegExp(`^${key}\\s+(\\d+)$`, 'm').exec(text)
    const value = Number(match?.[1])
    if (match === null || !Number.isSafeInteger(value)) throw new Error(`Missing or invalid ${key}`)
    return value
  }
  return { at, input: count('pswpin'), output: count('pswpout') }
}

/** Windowed page activity, not resident swap. A quiet window clears a previous hold. */
export function swapActivity(windowMs: number): (text: string, now: number) => number | null {
  let baseline: Counters | undefined
  let rate: number | null = null
  return (text, now) => {
    const next = counters(text, now)
    if (baseline === undefined || now < baseline.at || next.input < baseline.input || next.output < baseline.output) {
      baseline = next
      rate = null
    } else if (now - baseline.at >= windowMs) {
      rate = (next.input - baseline.input + next.output - baseline.output) * 1000 / (now - baseline.at)
      baseline = next
    }
    return rate
  }
}
