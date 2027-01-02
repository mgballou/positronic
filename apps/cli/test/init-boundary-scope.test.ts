import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { closeScratchRelease, scratchInstall } from './scratch-install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { readmeRoutes } from './readme-routes.js'

afterAll(closeScratchRelease)

const readAuditSource = `
import fs from 'node:fs'
import promises from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const auditFile = process.env['POSITRONIC_READ_AUDIT']
const entrypoint = process.argv[1] ?? ''
const cliEntry = /(?:^|\\/)positronic(?:\\.mjs)?$/.test(entrypoint)
const testTool = entrypoint.startsWith(process.env['POSITRONIC_TEST_TOOL_ROOT'] ?? '\\0')
if (cliEntry) process.env['POSITRONIC_READ_AUDIT_ACTIVE'] = '1'
const auditing = process.env['POSITRONIC_READ_AUDIT_ACTIVE'] === '1' && !testTool
const descriptorPaths = new Map<number, string>()
function absolutePath(path: unknown): string | undefined {
  if (typeof path !== 'string' && !(path instanceof URL) && !(path instanceof Uint8Array)) return undefined
  const value = path instanceof URL ? fileURLToPath(path) : typeof path === 'string' ? path : Buffer.from(path).toString()
  return resolve(value)
}
function record(path: unknown, method: string): void {
  if (!auditing || !auditFile || typeof path !== 'string' && !(path instanceof URL) && !(path instanceof Uint8Array)) return
  fs.appendFileSync(auditFile, JSON.stringify({ entrypoint, method, path: absolutePath(path) }) + '\\n')
}
function recordLoadedModule(url: string): void {
  if (url.startsWith('file:')) record(new URL(url), 'moduleLoad')
}
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context)
    recordLoadedModule(url)
    return result
  },
})
function recordDescriptor(fd: unknown, method: string): void {
  if (!auditing || typeof fd !== 'number' || fd < 3) return
  record(descriptorPaths.get(fd) ?? '/__positronic_unmapped_descriptor__/' + fd, method)
}
function instrument(target: Record<string, unknown>, method: string, accepts = (_args: unknown[]) => true): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    if (accepts(args)) record(args[0], method)
    return Reflect.apply(original, this, args)
  }
}
function opensForReading(args: unknown[]): boolean {
  const flags = args[1]
  return flags === undefined || typeof flags === 'string' && (flags.startsWith('r') || flags.includes('+')) || typeof flags === 'number' && (flags & 3) !== 1
}
function recordDirectoryEntries(path: unknown, entries: unknown, method: string): void {
  if (!Array.isArray(entries)) return
  const base = absolutePath(path)
  if (!base) return
  for (const entry of entries) {
    const item = typeof entry === 'object' && entry !== null ? entry as { name?: unknown; parentPath?: unknown; path?: unknown } : undefined
    const rawName = typeof entry === 'string' || entry instanceof Uint8Array ? entry : item?.name
    const name = typeof rawName === 'string' ? rawName : rawName instanceof Uint8Array ? Buffer.from(rawName).toString() : undefined
    const parent = typeof item?.parentPath === 'string' ? item.parentPath : typeof item?.path === 'string' ? item.path : base
    if (name !== undefined) record(resolve(parent, name), method + 'Entry')
  }
}
function instrumentDirectoryListing(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    const path = args[0]
    record(path, method)
    const callbackIndex = args.findIndex((value, index) => index > 0 && typeof value === 'function')
    if (callbackIndex >= 0) {
      const callback = args[callbackIndex] as (...callbackArgs: unknown[]) => unknown
      args[callbackIndex] = function(this: unknown, ...callbackArgs: unknown[]): unknown {
        if (!callbackArgs[0]) recordDirectoryEntries(path, callbackArgs[1], method)
        return Reflect.apply(callback, this, callbackArgs)
      }
      return Reflect.apply(original, this, args)
    }
    const result = Reflect.apply(original, this, args)
    if (result && typeof result === 'object' && 'then' in result && typeof (result as { then?: unknown }).then === 'function') {
      return (result as Promise<unknown>).then(entries => {
        recordDirectoryEntries(path, entries, method)
        return entries
      })
    }
    recordDirectoryEntries(path, result, method)
    return result
  }
}
function instrumentGlob(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    const pattern = args[0]
    const options = args.find(value => typeof value === 'object' && value !== null && 'cwd' in value) as { cwd?: unknown } | undefined
    const cwd = options?.cwd instanceof URL ? fileURLToPath(options.cwd) : options?.cwd
    const base = typeof cwd === 'string' ? cwd : process.cwd()
    const patterns = Array.isArray(pattern) ? pattern : [pattern]
    const positive = patterns.filter((item): item is string => typeof item === 'string' && !item.startsWith('!'))
    for (const item of positive) record(resolve(base, item), method)
    if (!positive.length) record(resolve(base), method)
    const callbackIndex = args.findIndex((value, index) => index > 0 && typeof value === 'function')
    if (callbackIndex >= 0) {
      const callback = args[callbackIndex] as (...callbackArgs: unknown[]) => unknown
      args[callbackIndex] = function(this: unknown, ...callbackArgs: unknown[]): unknown {
        const matches = callbackArgs[1]
        if (!callbackArgs[0] && Array.isArray(matches)) for (const match of matches) recordGlobMatch(match, base, method)
        return Reflect.apply(callback, this, callbackArgs)
      }
    }
    const matches = Reflect.apply(original, this, args)
    if (method === 'globSync' && Array.isArray(matches)) {
      for (const match of matches) recordGlobMatch(match, base, method)
      return matches
    }
    const iterator = matches && typeof matches === 'object' && Symbol.asyncIterator in matches
      ? (matches as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      : undefined
    if (!iterator) return matches
    const wrapped = {
      async next(...nextArgs: unknown[]) {
        const result = await iterator.next(...nextArgs as [])
        if (!result.done) recordGlobMatch(result.value, base, method)
        return result
      },
      async return(value?: unknown) {
        if (iterator.return) return iterator.return(value)
        return { done: true as const, value }
      },
      async throw(error?: unknown) {
        if (iterator.throw) return iterator.throw(error)
        throw error
      },
      [Symbol.asyncIterator]() { return this },
    }
    return wrapped
  }
}
function recordGlobMatch(match: unknown, cwd: string, method: string): void {
  if (typeof match === 'string') { record(resolve(cwd, match), method); return }
  if (typeof match !== 'object' || match === null || !('name' in match)) return
  const item = match as { name: unknown; parentPath?: unknown; path?: unknown }
  const parent = typeof item.parentPath === 'string' ? item.parentPath : typeof item.path === 'string' ? item.path : cwd
  if (typeof item.name === 'string') record(resolve(parent, item.name), method)
}
function instrumentOpenCallback(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    const path = absolutePath(args[0])
    const callback = args[args.length - 1]
    if (typeof callback !== 'function') return Reflect.apply(original, this, args)
    if (opensForReading(args)) record(args[0], method)
    args[args.length - 1] = function(this: unknown, ...values: unknown[]): unknown {
      const fd = values[1]
      if (!values[0] && typeof fd === 'number' && path) descriptorPaths.set(fd, path)
      return Reflect.apply(callback, this, values)
    }
    return Reflect.apply(original, this, args)
  }
}
function instrumentOpenSync(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    const path = absolutePath(args[0])
    if (opensForReading(args)) record(args[0], method)
    const fd = Reflect.apply(original, this, args)
    if (typeof fd === 'number' && path) descriptorPaths.set(fd, path)
    return fd
  }
}
function instrumentOpenPromise(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    const path = absolutePath(args[0])
    if (opensForReading(args)) record(args[0], method)
    return (Reflect.apply(original, this, args) as Promise<Record<string, unknown>>).then(handle => {
      const fd = handle['fd']
      if (typeof fd === 'number' && path) descriptorPaths.set(fd, path)
      for (const readMethod of ['read', 'readv', 'readFile', 'readLines', 'createReadStream', 'readableWebStream']) {
        const read = handle[readMethod]
        if (typeof read !== 'function') continue
        handle[readMethod] = function(this: unknown, ...readArgs: unknown[]): unknown {
          if (typeof fd === 'number') recordDescriptor(fd, readMethod)
          const result = Reflect.apply(read, this, readArgs)
          if (readMethod === 'createReadStream' && typeof result === 'object' && result !== null && 'once' in result && typeof (result as { once?: unknown }).once === 'function' && (readArgs[0] as { autoClose?: unknown } | undefined)?.autoClose !== false) {
            (result as { once: (event: string, callback: () => void) => unknown }).once('close', () => { if (typeof fd === 'number') descriptorPaths.delete(fd) })
          }
          return result
        }
      }
      const close = handle['close']
      if (typeof close === 'function' && typeof fd === 'number') handle['close'] = function(this: unknown, ...closeArgs: unknown[]): unknown {
        return (Reflect.apply(close, this, closeArgs) as Promise<unknown>).finally(() => descriptorPaths.delete(fd))
      }
      const dispose = handle[Symbol.asyncDispose]
      if (typeof dispose === 'function' && typeof fd === 'number') handle[Symbol.asyncDispose] = function(this: unknown, ...disposeArgs: unknown[]): unknown {
        return (Reflect.apply(dispose, this, disposeArgs) as Promise<unknown>).finally(() => descriptorPaths.delete(fd))
      }
      return handle
    })
  }
}
function instrumentDescriptorRead(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    recordDescriptor(args[0], method)
    return Reflect.apply(original, this, args)
  }
}
function instrumentCloseCallback(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    const fd = args[0]
    const callback = args[args.length - 1]
    if (typeof callback !== 'function') return Reflect.apply(original, this, args)
    args[args.length - 1] = function(this: unknown, ...values: unknown[]): unknown {
      if (!values[0] && typeof fd === 'number') descriptorPaths.delete(fd)
      return Reflect.apply(callback, this, values)
    }
    return Reflect.apply(original, this, args)
  }
}
function instrumentCloseSync(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    const result = Reflect.apply(original, this, args)
    if (typeof args[0] === 'number') descriptorPaths.delete(args[0])
    return result
  }
}
function instrumentFileRead(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    if (typeof args[0] === 'number') recordDescriptor(args[0], method)
    else record(args[0], method)
    return Reflect.apply(original, this, args)
  }
}
function instrumentReadStream(target: Record<string, unknown>, method: string): void {
  const original = target[method]
  if (typeof original !== 'function') return
  target[method] = function(this: unknown, ...args: unknown[]): unknown {
    const options = args[1] as { fd?: unknown; autoClose?: unknown } | undefined
    const fd = typeof args[0] === 'number' ? args[0] : typeof options?.fd === 'number' ? options.fd : undefined
    if (typeof fd === 'number') recordDescriptor(fd, method)
    else record(args[0], method)
    const stream = Reflect.apply(original, this, args)
    if (typeof fd === 'number' && options?.autoClose !== false && typeof stream === 'object' && stream !== null && 'once' in stream && typeof (stream as { once?: unknown }).once === 'function') {
      (stream as { once: (event: string, callback: () => void) => unknown }).once('close', () => descriptorPaths.delete(fd))
    }
    return stream
  }
}
const synchronous = fs as unknown as Record<string, unknown>
const asynchronous = promises as unknown as Record<string, unknown>
for (const method of ['realpath', 'realpathSync', 'readlink', 'readlinkSync', 'stat', 'statSync', 'lstat', 'lstatSync', 'access', 'accessSync', 'exists', 'existsSync', 'statfs', 'statfsSync', 'opendir', 'opendirSync', 'openAsBlob', 'copyFile', 'copyFileSync', 'cp', 'cpSync']) {
  instrument(synchronous, method)
  instrument(asynchronous, method)
}
for (const method of ['readdir', 'readdirSync']) {
  instrumentDirectoryListing(synchronous, method)
  instrumentDirectoryListing(asynchronous, method)
}
instrumentFileRead(synchronous, 'readFile')
instrumentFileRead(synchronous, 'readFileSync')
instrumentFileRead(asynchronous, 'readFile')
instrumentReadStream(synchronous, 'createReadStream')
instrumentGlob(synchronous, 'globSync')
instrumentGlob(synchronous, 'glob')
instrumentGlob(asynchronous, 'glob')
instrumentOpenCallback(synchronous, 'open')
instrumentOpenSync(synchronous, 'openSync')
instrumentOpenPromise(asynchronous, 'open')
instrumentCloseCallback(synchronous, 'close')
instrumentCloseSync(synchronous, 'closeSync')
for (const method of ['read', 'readSync', 'readv', 'readvSync']) instrumentDescriptorRead(synchronous, method)
syncBuiltinESMExports()
`

async function canonical(path: string): Promise<string> {
  try { return await realpath(resolve(path)) }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    const absolute = resolve(path)
    const parent = dirname(absolute)
    if (parent === absolute) throw error
    return join(await canonical(parent), relative(parent, absolute))
  }
}

function inside(path: string, root: string): boolean {
  const remainder = relative(root, path)
  return !remainder || remainder !== '..' && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder)
}

function ancestors(path: string): string[] {
  const paths: string[] = []
  let current = resolve(path)
  while (true) {
    paths.push(current)
    const parent = dirname(current)
    if (parent === current) return paths
    current = parent
  }
}

type AuditRecord = { entrypoint: string; method: string; path: string }

/** Only the kernel metadata needed to identify a Linux lock holder. */
function lockProcessMetadata(read: AuditRecord): boolean {
  if (read.method === 'readFileSync') {
    return read.path === '/proc/sys/kernel/random/boot_id' || /^\/proc\/[1-9][0-9]*\/stat$/.test(read.path)
  }
  return read.method === 'readlinkSync' && /^\/proc\/(?:self|[1-9][0-9]*)(?:\/ns\/pid)?$/.test(read.path)
}

async function expectAuditScope(
  reads: AuditRecord[],
  allowedRoots: string[],
  listingRoots: string[],
  metadataProbeBases: string[],
  forbiddenPaths: string[],
  allowedFiles: string[] = [],
): Promise<void> {
  const canonicalRoots = await Promise.all(allowedRoots.map(canonical))
  const canonicalFiles = await Promise.all(allowedFiles.map(canonical))
  const listingOnlyRoots = await Promise.all(listingRoots.map(canonical))
  const metadataProbeMethods = ['realpath', 'realpathSync', 'readlink', 'readlinkSync', 'stat', 'statSync', 'lstat', 'lstatSync', 'access', 'accessSync', 'exists', 'existsSync', 'statfs', 'statfsSync']
  const metadataProbePaths = await Promise.all([...new Set(metadataProbeBases.flatMap(ancestors))].map(canonical))
  expect(reads.length).toBeGreaterThan(0)
  expect(reads.some(read => read.method === 'moduleLoad')).toBe(true)
  expect(reads.some(read => /(?:^|\/)positronic(?:\.mjs)?$/.test(read.entrypoint))).toBe(true)
  expect(reads.some(read => read.entrypoint.endsWith('/scripts/collect.mjs'))).toBe(true)
  const outside = await Promise.all(reads.map(async read => ({ ...read, path: await canonical(read.path) })))
  const readMethods = ['readFile', 'readFileSync', 'read', 'readSync', 'readv', 'readvSync', 'readLines', 'readableWebStream', 'readdir', 'readdirSync', 'readdirEntry', 'readdirSyncEntry', 'moduleLoad', 'realpath', 'realpathSync', 'readlink', 'readlinkSync', 'stat', 'statSync', 'lstat', 'lstatSync', 'access', 'accessSync', 'exists', 'existsSync', 'statfs', 'statfsSync', 'opendir', 'opendirSync', 'createReadStream', 'openAsBlob', 'glob', 'globSync', 'open', 'openSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync']
  const outOfScopeReads = outside.filter(read => {
    if (!readMethods.includes(read.method) || canonicalRoots.some(root => inside(read.path, root)) || canonicalFiles.includes(read.path)) return false
    if (lockProcessMetadata(read)) return false
    // Record every returned name; these exact bootstrap directory listings never include fixture private filenames.
    if (['readdir', 'readdirSync'].includes(read.method) && listingOnlyRoots.includes(read.path)) return false
    if (['readdirEntry', 'readdirSyncEntry'].includes(read.method) && listingOnlyRoots.some(root => directChild(read.path, root))) return false
    if (metadataProbeMethods.includes(read.method) && metadataProbePaths.includes(read.path)) return false
    return true
  })
  expect(outOfScopeReads).toEqual([])
  expect(outside.some(read => forbiddenPaths.includes(read.path))).toBe(false)
}

function directChild(path: string, root: string): boolean {
  const remainder = relative(root, path)
  return remainder !== '' && remainder !== '..' && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder) && !remainder.includes(sep)
}

const packageCommand = 'npx --yes --package "$POSITRONIC_TARBALL" positronic'

// readme.test.ts runs the npx route itself. Here npx only added an npm exec
// install on every run; install the scratch tarball once, offline, before the
// audit starts, and run that install's bin as the route's `positronic`.
function installRelease(scratch: Awaited<ReturnType<typeof scratchInstall>>): void {
  const prefix = join(scratch.root, 'installed-release')
  execFileSync('npm', ['install', '--prefix', prefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', scratch.env['POSITRONIC_TARBALL']!], {
    cwd: scratch.root, env: scratch.env, encoding: 'utf8', timeout: 120_000, stdio: 'pipe',
  })
  scratch.env['POSITRONIC_INSTALLED_BIN'] = join(prefix, 'node_modules/.bin')
}

function installedRoute(code: string): string {
  if (code.split(packageCommand).length !== 2) throw new Error(`The SETUP.md install route no longer runs ${packageCommand} once`)
  return code.replace(packageCommand, 'PATH="$POSITRONIC_INSTALLED_BIN:$PATH" positronic')
}

test('init and installed commands stay inside a non-default instance and recall scope', async () => {
  const scratch = await scratchInstall()
  try {
    const answers = `nova\n${scratch.folder}\ncodex\n\n\n`
    const readmeRoute = readmeRoutes(await readFile('SETUP.md', 'utf8')).find(item => item.name === 'install')!
    installRelease(scratch)
    const route = { ...readmeRoute, code: installedRoute(readmeRoute.code) }
    const auditFile = join(scratch.root, 'cli-read-audit.jsonl')
    const preloader = join(scratch.root, 'cli-read-audit.ts')
    await writeFile(preloader, readAuditSource)
    scratch.env['POSITRONIC_READ_AUDIT'] = auditFile
    scratch.env['POSITRONIC_READ_AUDIT_ACTIVE'] = '0'
    scratch.env['POSITRONIC_TEST_TOOL_ROOT'] = join(scratch.root, 'tools')
    scratch.env['NODE_OPTIONS'] = `--import=${preloader}`

    const homeForeign = join(scratch.home, 'outside-repositories/foreign')
    const homeDefaultIndex = join(scratch.home, '.memex')
    const homeOtherInstance = join(scratch.home, '.local/state/positronic/other-instance')
    await Promise.all([
      mkdir(join(homeForeign, '.git'), { recursive: true }),
      mkdir(homeDefaultIndex, { recursive: true }),
      mkdir(join(homeOtherInstance, 'sentinels'), { recursive: true }),
    ])
    await Promise.all([
      writeFile(join(homeForeign, 'private.md'), 'must not be read'),
      writeFile(join(homeDefaultIndex, 'private.md'), 'must not be read'),
      writeFile(join(homeOtherInstance, 'sentinels/private.json'), '{"private":true}'),
    ])

    scratch.execute(route.code, answers)

    let config = await readConfig(scratch.folder)
    const wanted = join(scratch.root, 'work-repositories/wanted')
    const foreign = homeForeign
    const recall = join(scratch.root, 'separate-work-index')
    await Promise.all([
      mkdir(join(wanted, '.git'), { recursive: true }),
      mkdir(join(foreign, '.git'), { recursive: true }),
      mkdir(recall, { recursive: true }),
    ])
    config.scope = { repos: [wanted], recall, vault: join(scratch.folder, 'vault') }

    await writeConfig(config)
    scratch.execute('positronic init --force', answers)

    const observedRecallRoot = join(scratch.root, 'observed-recall-root')
    const memex = join(scratch.root, 'memex-stub')
    await writeFile(memex, `#!/bin/sh\nprintf '%s\\n' "$5" > '${observedRecallRoot}'\nprintf '[]'\n`)
    await chmod(memex, 0o755)
    config = await readConfig(scratch.folder)
    config.recall = { memex: { root: recall, claude: join(scratch.home, '.claude/projects'), binary: memex, clis: [], exclude: [], embeddings: false, schedule: { every: 'day', hour: 18 } } }
    await writeConfig(config)

    const collected = JSON.parse(scratch.execute(`positronic collect --folder "${scratch.folder}"`)) as { repos: string[] }
    expect(collected.repos).toEqual([await realpath(wanted)])
    expect(scratch.execute(`positronic recall --folder "${scratch.folder}" scope-check`)).toContain('recall returned nothing')
    expect(await readFile(observedRecallRoot, 'utf8')).toBe(`${recall}\n`)

    const reads = (await readFile(auditFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as AuditRecord)
    const installedPackageRoots = reads.filter(read => read.entrypoint.endsWith('/.bin/positronic')).map(read => join(dirname(dirname(read.entrypoint)), 'positronic'))
    expect(new Set(installedPackageRoots)).toEqual(new Set([join(scratch.root, 'installed-release/node_modules/positronic')]))
    const allowedRoots = [config.folder, ...Object.values(config.roots), ...config.scope.repos, config.scope.recall, config.scope.vault,
      ...installedPackageRoots, scratch.env['DEVELOPMENT_SKELETON']!,
      process.execPath, join(scratch.home, '.agents/skills'), join(scratch.home, '.claude/skills'), join(scratch.home, '.codex'), join(scratch.home, '.pi/agent/skills'),
      ...Object.values(config.roots).map(root => join(root, 'skills')), join(scratch.home, '.local/state/positronic/machine'),
      join(scratch.home, '.local/state/positronic', config.name), join(scratch.home, '.local/bin'), join(scratch.home, 'Library/LaunchAgents'),
      join(scratch.home, '.config/systemd/user'), resolve(dirname(config.runtime!), '..')]
    const metadataProbeBases = [scratch.root, join(scratch.home, '.local/share/positronic', config.name, 'releases'), join(scratch.home, '.local/state/positronic')]
    const forbiddenPaths = await Promise.all([join(homeForeign, 'private.md'), join(homeDefaultIndex, 'private.md'), join(homeOtherInstance, 'sentinels/private.json')].map(canonical))
    await expectAuditScope(reads, allowedRoots, [scratch.home, join(scratch.home, '.config/positronic')], metadataProbeBases, forbiddenPaths, [join(scratch.home, '.claude.json')])
  } finally {
    await scratch.close()
  }
}, 300_000)
