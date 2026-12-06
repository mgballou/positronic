/**
 * Finds code that writes a control file, in any language the workspace holds.
 *
 * A control writer is anything that opens the repository layer for control
 * files, or names a control folder: the state folder's `control/` or an
 * instance's old `var/control/`. Tests are not scanned, so they may plant
 * files; neither is `apps/cli`, the one writer allowed.
 */

import { readdir, readFile } from 'node:fs/promises'
import { extname, join, relative, sep } from 'node:path'

export type Writer = { readonly file: string; readonly line: number; readonly text: string }

const SKIPPED_DIRS = new Set([
  'node_modules', '.git', '.pnpm-store', 'dist', 'coverage', 'test', 'tests', '__tests__', 'fixtures',
])
const SCANNED = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py', '.sh', '.md'])
const THE_WRITER = join('apps', 'cli')

export const CONTROL_WRITER_PATTERNS: readonly RegExp[] = [
  /repository\(\s*['"`]controlFile['"`]\s*\)/,
  /recordFile\(\s*(?:ControlFileSchema|RecordSchemas\.controlFile)\b/,
  /RecordSchemas\[\s*['"`]controlFile['"`]\s*\]/,
  /\bvar\/control\b/,
  /positronic\/[^'"`\s]*\/control\b/,
  /join\([^)]*['"`]control['"`]/,
]

const isTestFile = (name: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)

async function* sources(root: string, dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name) || relative(root, path) === THE_WRITER) continue
      yield* sources(root, path)
    } else if (entry.isFile() && SCANNED.has(extname(entry.name)) && !isTestFile(entry.name)) {
      yield path
    }
  }
}

/** Every line under `root`, outside the CLI and tests, that writes a control file. */
export const findControlWriters = async (root: string): Promise<Writer[]> => {
  const found: Writer[] = []
  for await (const path of sources(root, root)) {
    const lines = (await readFile(path, 'utf8')).split('\n')
    lines.forEach((text, index) => {
      if (CONTROL_WRITER_PATTERNS.some((pattern) => pattern.test(text))) {
        found.push({ file: relative(root, path).split(sep).join('/'), line: index + 1, text: text.trim() })
      }
    })
  }
  return found
}
