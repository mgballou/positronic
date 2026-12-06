/** The only process-start failure this test may skip in a restricted sandbox. */
export const isUptimeRefusal = (thrown: unknown): boolean => {
  if (typeof thrown !== 'object' || thrown === null) return false
  if (!('code' in thrown) || !('syscall' in thrown)) return false
  return thrown.code === 'EPERM' && thrown.syscall === 'uptime'
}
