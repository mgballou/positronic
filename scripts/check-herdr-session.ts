import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// Only this module may name the herdr program; every call it builds carries a session.
const boundary = 'packages/runtime/src/herdr-session.ts'
const sourceExtensions = new Set(['.js', '.mjs', '.ts', '.tsx'])
// The program alone, or a shell line that starts with it.
const herdrProgram = /^\s*herdr(?:\s|$)/u

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const root = path.resolve(process.argv[2] ?? repositoryRoot)
const violations: string[] = []

for (const directory of ['packages', 'apps']) await scanDirectory(path.join(root, directory), directory, false)

if (violations.length > 0) {
  for (const violation of violations) {
    console.error(`Herdr session scan failed: herdr call outside the session boundary at ${violation}; fix: call runHerdr from ${boundary}`)
  }
  process.exit(1)
}

console.log('Herdr session scan passed.')

async function scanDirectory(directory: string, relativeDirectory: string, inSource: boolean): Promise<void> {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (!inSource && error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }

  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name)
    const absolutePath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') await scanDirectory(absolutePath, relativePath, inSource || entry.name === 'src')
    } else if (inSource && entry.isFile() && sourceExtensions.has(path.extname(entry.name)) && relativePath !== boundary) {
      scanFile(await readFile(absolutePath, 'utf8'), relativePath)
    }
  }
}

function scanFile(contents: string, relativePath: string): void {
  const source = ts.createSourceFile(relativePath, contents, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node): void => {
    if (namesHerdr(node)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
      violations.push(`${relativePath}:${line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

function namesHerdr(node: ts.Node): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return herdrProgram.test(node.text)
  if (ts.isTemplateExpression(node)) return herdrProgram.test(node.head.text)
  return false
}
