import { build } from 'esbuild'
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import process from 'node:process'

// The tag names the release. `v<version>` releases the workspace version; a pre-release tag
// `v<version>-<label>`, such as v0.1.0-rc.1 or v0.1.0-beta-1, releases `<version>-<label>`.
/** @param {string} version @param {string | undefined} tag @returns {string} */
export function releaseVersion(version, tag) {
  if (!tag) return version
  if (tag === `v${version}`) return version
  const label = tag.startsWith(`v${version}-`) ? tag.slice(version.length + 2) : ''
  if (!/^(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*$/.test(label)) {
    throw new Error('Tag must match package version')
  }
  return `${version}-${label}`
}

export async function buildRelease(output = 'dist') {
  const root = resolve(import.meta.dirname, '..')
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  for (const part of ['apps/cli', 'apps/daemon', ...['deciding', 'records', 'store', 'runtime', 'locks'].map(name => `packages/${name}`)]) {
    const metadata = JSON.parse(await readFile(resolve(root, part, 'package.json'), 'utf8'))
    if (metadata.version !== manifest.version) throw new Error(`Version mismatch in ${part}; update all workspace versions together`)
  }
  const version = releaseVersion(manifest.version, process.env.RELEASE_TAG)
  const directory = resolve(root, output)
  await rm(directory, { recursive: true, force: true })
  // Read git status after clearing any prior output folder and before writing new artifacts so a custom output path does not mark a clean tree dirty.
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim().length > 0
  let tag = null
  try {
    tag = execFileSync('git', ['describe', '--tags', '--exact-match'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    tag = null
  }
  const stamp = { commit, branch, dirty, tag }
  const pkg = resolve(directory, 'package')
  await mkdir(pkg, { recursive: true })
  await build({ entryPoints: [resolve(root, 'apps/cli/src/bin.ts')], outfile: resolve(pkg, 'bin/positronic.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24' })
  const binary = resolve(pkg, 'bin/positronic.mjs')
  await writeFile(binary, (await readFile(binary, 'utf8')).replace(/^#![^\n]*/, '#!/usr/bin/env node'))
  await chmod(resolve(pkg, 'bin/positronic.mjs'), 0o755)
  for (const name of ['deciding', 'records', 'store', 'runtime', 'locks']) {
    await build({ entryPoints: [resolve(root, `packages/${name}/src/index.ts`)], outfile: resolve(pkg, `engine/${name}.mjs`), bundle: true, platform: 'node', format: 'esm', target: 'node24' })
  }
  for (const name of ['skeleton', 'skills']) await cp(resolve(root, name), resolve(pkg, name), { recursive: true })
  await cp(resolve(root, 'README.md'), resolve(pkg, 'README.md'))
  await cp(resolve(root, 'LICENSE'), resolve(pkg, 'LICENSE'))
  await writeFile(resolve(pkg, 'package.json'), JSON.stringify({ name: 'positronic', version, license: 'Apache-2.0', stamp, type: 'module', bin: { positronic: 'bin/positronic.mjs' }, engines: { node: '>=24 <27' }, exports: Object.fromEntries(['deciding', 'records', 'store', 'runtime', 'locks'].map(name => [`./${name}`, `./engine/${name}.mjs`])) }, null, 2))
  for (const channel of ['claude-plugin', 'agent-plugin']) {
    const plugin = resolve(directory, channel)
    await mkdir(resolve(plugin, 'skills'), { recursive: true })
    await cp(resolve(root, 'skills/asking-positronic'), resolve(plugin, 'skills/asking-positronic'), { recursive: true })
    await cp(resolve(root, 'LICENSE'), resolve(plugin, 'LICENSE'))
    const manifestPath = channel === 'claude-plugin' ? '.claude-plugin/plugin.json' : 'plugin.json'
    if (channel === 'claude-plugin') await mkdir(resolve(plugin, '.claude-plugin'))
    await writeFile(resolve(plugin, manifestPath), JSON.stringify({ ...(channel === 'agent-plugin' ? { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' } : {}), name: 'positronic', version, description: 'Positronic skills' }, null, 2))
    execFileSync('tar', ['-czf', resolve(directory, `positronic-${channel}-${version}.tgz`), '-C', plugin, '.'], { timeout: 30000 })
  }
  execFileSync('npm', ['pack', pkg, '--pack-destination', directory, '--ignore-scripts', '--cache', resolve(directory, 'npm-cache')], { timeout: 30000, stdio: 'pipe' })
  return { directory, version }
}

if (process.argv[1] === import.meta.filename) await buildRelease(process.argv[2] ?? 'dist')
