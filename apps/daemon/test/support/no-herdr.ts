import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * A PATH whose `herdr` fails at once, as herdr does with no server for the session, for a test that
 * spawns the daemon and needs no pane. The daemon wakes the run pane at boot (`herdr --session <instance>
 * agent prompt <instance>-runner ...`); without this a spawned daemon sends that prompt to the host's
 * own herdr, and to a live session of the same name if one is running.
 */
export async function pathWithoutHerdr(scratch: string): Promise<string> {
  const bin = join(scratch, 'no-herdr-bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'herdr'), "#!/bin/sh\necho 'herdr: no server is running for this session' >&2\nexit 1\n")
  await chmod(join(bin, 'herdr'), 0o755)
  return `${bin}:${process.env['PATH'] ?? ''}`
}
