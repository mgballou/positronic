import type { InstallConfig } from './install-config.js'

export const shellQuote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`

/**
 * A command a person can paste to repair this instance. It names the configured release, never the
 * `positronic` on PATH: that link can still reach an older release, or another instance's.
 */
export function repairCommand(config: Pick<InstallConfig, 'folder' | 'runtime'>, command: string, args = `--folder ${shellQuote(config.folder)}`): string {
  return `${shellQuote(config.runtime ?? '<path to the intended release binary>')} ${command} ${args}`
}
