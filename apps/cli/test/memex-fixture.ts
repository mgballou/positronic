import { spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, resolve } from 'node:path'

function executablePath(program: string): string {
  const candidates = program.includes('/') ? [resolve(program)] :
    (process.env['PATH'] ?? '').split(delimiter).map(directory => resolve(directory, program))
  return candidates.find(candidate => {
    try { accessSync(candidate, constants.X_OK); return true } catch { return false }
  }) ?? program
}

// The fixture persists this as recall.memex.binary, which requires an absolute path.
export const memex = executablePath(process.env['POSITRONIC_MEMEX_BINARY'] ?? 'memex')
const probe = spawnSync(memex, ['--version'], { encoding: 'utf8', timeout: 10_000 })
const version = /^memex (\d+)\.(\d+)\.(\d+)/.exec(probe.stdout ?? '')
export const hasSupportedMemex = probe.status === 0 && version !== null
  && (Number(version[1]) > 0 || Number(version[2]) > 32 || (Number(version[2]) === 32 && Number(version[3]) >= 0))
