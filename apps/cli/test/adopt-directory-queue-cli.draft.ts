import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type Row = { readonly name: string; readonly brief: string; readonly preconditions?: readonly { kind: 'after'; tasks: readonly string[] }[] }

export const row = (name: string, after: readonly string[] = []): Row => ({
  name,
  brief: `queue/briefs/${name}.md`,
  ...after.length > 0 ? { preconditions: [{ kind: 'after', tasks: after }] } : {},
})

/** A directory queue shaped like the legacy instance's: two lanes, two files in one lane, a pending row, a completion record. */
export const directoryQueue: Record<string, unknown> = {
  'queue/night/tasks.json': { tasks: [row('night-first'), row('night-second', ['night-first'])] },
  'queue/night/21-more-night.json': { tasks: [row('night-third', ['night-second'])] },
  'queue/noon/tasks.json': { tasks: [row('noon-first', ['night-first'])] },
  'queue/pending/pending-first.json': row('pending-first', ['noon-first']),
  'var/dispatch/done/night-first.json': {
    task: 'night-first', finished_at: '2026-11-01T00:00:00Z', elapsed_minutes: 1, status: 'done', outcome: 'Fixture completed.', next: null, produced: [],
  },
}

export async function writeTree(root: string, files: Record<string, unknown>): Promise<void> {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), `${JSON.stringify(body, null, 2)}\n`)
  }
}

/** Every file under a folder with its SHA-256, by relative path. */
export async function treeHashes(root: string, prefix = ''): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      Object.assign(result, await treeHashes(root, rel))
    } else if (entry.isFile()) {
      result[rel] = createHash('sha256').update(await readFile(join(root, rel))).digest('hex')
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)))
}

