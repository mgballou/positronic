import { mkdir, open, readFile, realpath, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { replaceFile } from './files.js'

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** Register one exact agy workspace, serialized across starts. Session mode is set on launch. */
export async function recordAgyWorkspaceTrust(cwd: string, home = process.env['HOME'] ?? homedir()): Promise<string> {
  const directory = await realpath(cwd).catch(() => resolve(cwd))
  const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json')
  const lock = `${settings}.lock`
  await mkdir(dirname(settings), { recursive: true })
  let handle
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      handle = await open(lock, 'wx', 0o600)
      break
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'EEXIST') throw error
      await pause(10)
    }
  }
  if (handle === undefined) throw new Error(`Timed out waiting for agy settings lock ${lock}`)
  try {
    let settingsValue: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(await readFile(settings, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('settings.json must contain an object')
      settingsValue = parsed as Record<string, unknown>
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        settingsValue = {}
      } else {
        throw error
      }
    }
    const workspaces = settingsValue['trustedWorkspaces']
    if (workspaces !== undefined && (!Array.isArray(workspaces) || workspaces.some((item) => typeof item !== 'string'))) {
      throw new Error('settings.json trustedWorkspaces must be an array of paths')
    }
    const trustedWorkspaces = [...new Set([...(workspaces as string[] | undefined ?? []), directory])]
    await replaceFile(settings, `${JSON.stringify({
      ...settingsValue,
      ...(Object.hasOwn(settingsValue, 'agentMode') ? {} : { agentMode: 'auto' }),
      trustedWorkspaces,
    }, null, 2)}\n`)
    return settings
  } finally {
    await handle.close()
    await unlink(lock).catch(() => undefined)
  }
}
