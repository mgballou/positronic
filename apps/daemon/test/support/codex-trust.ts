import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Codex trust for the directories a daemon test starts Codex rows in. The
 * daemon holds a Codex row at claim until `<roots.codex>/config.toml` trusts
 * its cwd (or that cwd's git root), so a test that starts one writes the entry
 * the person would have.
 */
export async function trustCodexCwds(codexRoot: string, ...cwds: readonly string[]): Promise<void> {
  await mkdir(codexRoot, { recursive: true })
  await writeFile(
    join(codexRoot, 'config.toml'),
    cwds.map((cwd) => `[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`).join('\n'),
  )
}
