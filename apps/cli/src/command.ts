import { execFileSync } from 'node:child_process'
export type Command = (command: string, args: string[], cwd?: string, env?: Readonly<Record<string, string | undefined>>, maxBuffer?: number) => string
export const command: Command = (program, args, cwd, env, maxBuffer) => execFileSync(program, args, {
  ...(cwd === undefined ? {} : { cwd }), encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  ...(env === undefined ? {} : { env }),
  ...(maxBuffer === undefined ? {} : { maxBuffer }),
})
