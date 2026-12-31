import { execFileSync } from 'node:child_process'
import type { InstallConfig } from './install-config.js'
export type Command = (command: string, args: string[], cwd?: string, env?: Readonly<Record<string, string | undefined>>, maxBuffer?: number) => string
export const command: Command = (program, args, cwd, env, maxBuffer) => execFileSync(program, args, {
  ...(cwd === undefined ? {} : { cwd }), encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  ...(env === undefined ? {} : { env }),
  ...(maxBuffer === undefined ? {} : { maxBuffer }),
})

export const shellQuote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`

let cliEntryPoint: string | undefined

/** Only the CLI entry point registers itself. The daemon also uses these helpers. */
export function setCliEntryPoint(entry: string): void {
  cliEntryPoint = entry
}

export function cliInvocation(): readonly string[] {
  if (cliEntryPoint === undefined) return ['<path to the intended release binary>']
  // The checkout's entry point needs its TypeScript loader. The packaged binary is executable.
  return cliEntryPoint.endsWith('.ts')
    ? [process.execPath, '--import', import.meta.resolve('tsx'), cliEntryPoint]
    : [cliEntryPoint]
}

export function invokedCommand(command: string, invocation: readonly string[] = cliInvocation()): string {
  return `${invocation.map(shellQuote).join(' ')} ${command}`
}

/**
 * A command a person can paste to repair this instance. Prefer its configured release, since the
 * PATH link may reach an older release or another instance's. A caller may supply its own invocation.
 */
export function repairCommand(
  config: Pick<InstallConfig, 'folder' | 'runtime'>, command: string,
  args = `--folder ${shellQuote(config.folder)}`, fallback: readonly string[] = cliInvocation(),
): string {
  const invocation = config.runtime === undefined ? fallback : [config.runtime]
  return invokedCommand(args ? `${command} ${args}` : command, invocation)
}
