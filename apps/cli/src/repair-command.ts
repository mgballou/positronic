import type { InstallConfig } from './install-config.js'

export const shellQuote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`

/**
 * A command a person can paste to repair this instance. Prefer its configured release, since the
 * PATH link may reach an older release or another instance's. A caller may supply its own invocation.
 */
export function repairCommand(
  config: Pick<InstallConfig, 'folder' | 'runtime'>, command: string,
  args = `--folder ${shellQuote(config.folder)}`, fallback: readonly string[] = ['<path to the intended release binary>'],
): string {
  const invocation = config.runtime === undefined ? fallback : [config.runtime]
  return `${invocation.map(shellQuote).join(' ')} ${command} ${args}`
}
