import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { CONTROL_VERBS } from '@positronic/records'
import { parseControl } from '../src/control.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
/** What a release ships to an instance: init copies the skeleton and installs the skills. */
const shipped = ['skeleton', 'skills']

async function markdown(directory: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await markdown(path))
    else if (entry.name.endsWith('.md')) files.push(path)
  }
  return files
}

/** Every `positronic ...` line inside a fenced block, with each `<placeholder>` filled in. */
async function examples(): Promise<{ file: string; line: string; argv: string[] }[]> {
  const found: { file: string; line: string; argv: string[] }[] = []
  for (const root of shipped) {
    for (const file of await markdown(join(repo, root))) {
      const text = await readFile(file, 'utf8')
      for (const fence of text.matchAll(/^```[a-z]*\n([\s\S]*?)^```/gm)) {
        for (const line of fence[1]!.split('\n').map(line => line.trim()).filter(line => line.startsWith('positronic '))) {
          const argv = line.replace(/<[^>]+>/g, placeholder => placeholder.includes('instance') ? 'nova' : 'run-1').split(/\s+/).slice(1)
          found.push({ file: relative(repo, file), line, argv })
        }
      }
    }
  }
  return found
}

test('every control verb has a shipped example the CLI parser accepts as a write of that verb', async () => {
  const all = await examples()
  for (const verb of CONTROL_VERBS) {
    const mine = all.filter(example => example.argv[0] === verb)
    expect(mine.length, `no fenced example of positronic ${verb} in ${shipped.join(' or ')}`).toBeGreaterThan(0)
    for (const example of mine) {
      expect(parseControl(example.argv, {}), `${example.file}: ${example.line}`).toEqual({ kind: 'write', verb, run: 'run-1', instance: 'nova' })
    }
  }
})

test('the example check refuses a malformed or misspelled verb', () => {
  expect(parseControl(['stop', '--instance', 'nova'], {})).toEqual({ kind: 'bad', why: '--run is required' })
  expect(parseControl(['halt', '--run', 'run-1', '--instance', 'nova'], {})).toEqual({ kind: 'bad', why: 'halt is not a verb' })
})
