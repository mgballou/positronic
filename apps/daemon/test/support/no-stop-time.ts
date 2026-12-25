import type { InstallConfig } from '../../../cli/src/install-config.js'

/**
 * The config with no lane stop time, for a test on the real clock. A lane with `until`
 * refuses a row that cannot finish by it, so such a test would fail near that hour.
 */
export function withoutStopTimes(config: InstallConfig): InstallConfig {
  return { ...config, lanes: config.lanes.map((lane) => {
    const untimed = { ...lane }
    delete untimed.until
    return untimed
  }) }
}
