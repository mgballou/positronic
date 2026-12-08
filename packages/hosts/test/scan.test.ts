import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * The name scan covers listed names. This covers what no list can: an address or
 * a real home folder typed into the second-host code, docs or script.
 */
const root = resolve(import.meta.dirname, '../../..')

async function files(folder: string): Promise<string[]> {
  const entries = await readdir(join(root, folder), { withFileTypes: true })
  const found = await Promise.all(entries.filter((entry) => entry.name !== 'node_modules').map(async (entry) =>
    entry.isDirectory() ? files(`${folder}/${entry.name}`) : [`${folder}/${entry.name}`]))
  return found.flat()
}

const IPV4 = /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/
const HOME = /\/(?:home|Users)\/(?!someone\b)[A-Za-z0-9._-]+/
const TAILNET = /\.ts\.net\b/

describe('no machine of anyone\'s in the second-host files', () => {
  it('holds no address, tailnet name or home path', async () => {
    const paths = [...await files('packages/hosts'), 'docs/second-host.md', 'scripts/host-setup-macos.sh', 'apps/cli/src/hosts.ts']
    const hits: string[] = []
    for (const path of paths) {
      if (path.endsWith('/scan.test.ts')) continue
      const text = await readFile(join(root, path), 'utf8')
      if (IPV4.test(text) || HOME.test(text) || TAILNET.test(text)) hits.push(path)
    }
    expect(hits).toEqual([])
  })
})
