import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { copyFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'

const synchronousStepTimeout = 300_000

let sharedRelease: Promise<{ root: string; directory: string; fingerprint: string }> | undefined
let sharedReleaseRoot: string | undefined

async function releaseFingerprint(directory: string): Promise<string> {
  const hash = createHash('sha256')
  const visit = async (folder: string): Promise<void> => {
    const entries = await readdir(folder, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const path = join(folder, entry.name)
      const name = relative(directory, path)
      if (entry.isDirectory()) {
        hash.update(`directory:${name}\0`)
        await visit(path)
      } else if (entry.isSymbolicLink()) {
        hash.update(`symlink:${name}:${await readlink(path)}\0`)
      } else {
        hash.update(`file:${name}\0`)
        hash.update(await readFile(path))
      }
    }
  }
  await visit(directory)
  return hash.digest('hex')
}

function releaseForFile() {
  sharedRelease ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-test-release-'))
    sharedReleaseRoot = root
    const directory = join(root, 'release')
    execFileSync(process.execPath, [resolve('scripts/build-release.mjs'), directory], { timeout: synchronousStepTimeout })
    return { root, directory, fingerprint: await releaseFingerprint(directory) }
  })()
  return sharedRelease
}

export async function closeScratchRelease() {
  if (!sharedRelease && !sharedReleaseRoot) return
  try {
    if (sharedRelease) await sharedRelease
  } catch {
    // The build failure is reported by its test; cleanup still runs below.
  } finally {
    if (sharedReleaseRoot) await rm(sharedReleaseRoot, { recursive: true, force: true })
    sharedReleaseRoot = undefined
    sharedRelease = undefined
  }
}

export async function scratchInstall(options: { stubGit?: boolean; stubNpx?: boolean } = {}) {
  const release = await releaseForFile()
  const root = await mkdtemp(join(tmpdir(), 'positronic-packed-install-'))
  const home = join(root, 'scratch-home')
  const bin = join(root, 'tools')
  await mkdir(home)
  await mkdir(bin)
  const version = (JSON.parse(await readFile('package.json', 'utf8')) as { version: string }).version
  const fixture = join(bin, 'install-tools.mjs')
  copyFileSync(resolve('apps/cli/test/fixtures/install-tools.mjs'), fixture)
  await chmod(fixture, 0o755)
  for (const tool of ['git', 'herdr', 'claude', 'agent', 'copilot', 'codex', 'pi', 'opencode', 'agy', 'launchctl', 'systemctl', 'loginctl', 'memex', 'gh']) await symlink(fixture, join(bin, tool))
  if (options.stubNpx) await symlink(fixture, join(bin, 'npx'))
  const folder = join(root, 'non-default instance folder')
  const tarball = join(release.directory, `positronic-${version}.tgz`)
  const global = join(root, 'gitconfig')
  await writeFile(global, '[user]\nname = Test Person\nemail = person@example.com\n')
  const runtimeBin = join(home, '.local/share/positronic/nova/releases', version, 'bin')
  const env: Record<string, string | undefined> = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`, HOME: home, TMPDIR: tmpdir(), LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: join(home, '.config'), XDG_STATE_HOME: join(home, '.local/state'),
    GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1',
    POSITRONIC_TEST_STUB_GIT: options.stubGit ? '1' : undefined,
    npm_config_cache: join(root, 'npm-cache'), npm_config_offline: 'true', npm_config_update_notifier: 'false',
    INSTANCE_FOLDER: folder, INSTANCE_NAME: 'nova', POSITRONIC_VERSION: version, POSITRONIC_TARBALL: tarball,
    // The answers SETUP.md has the reader set; the answers file below still feeds each init.
    CHAT_HARNESS: 'codex', TASK_HARNESSES: '', LANES: 'none',
    POSITRONIC_TEST_BIN: join(release.directory, 'package/bin/positronic.mjs'),
    DEVELOPMENT_SKELETON: join(release.directory, 'package/skeleton'),
    POSITRONIC_TEST_STATE: join(root, 'herdr-state.json'), POSITRONIC_TEST_LOG: join(root, 'tool-log.jsonl'), POSITRONIC_TEST_TARBALL: tarball,
    POSITRONIC_TEST_ANSWERS: join(root, 'answers.txt'),
  }
  const execute = (code: string, answers = `nova\n${folder}\ncodex\n\n\n`) => {
    writeFileSync(env['POSITRONIC_TEST_ANSWERS']!, answers)
    const input = code.replace(/^(.*\bpositronic init\b.*)$/gm, '$1 < "$POSITRONIC_TEST_ANSWERS"')
    let output: string
    try {
      output = execFileSync('/bin/sh', ['-eu', '-c', input], { cwd: root, env, encoding: 'utf8', timeout: synchronousStepTimeout, stdio: 'pipe' })
    } catch (error) {
      const detail = error as { stderr?: Buffer | string; stdout?: Buffer | string; status?: number; signal?: string }
      const stderr = detail.stderr?.toString()
      const stdout = detail.stdout?.toString()
      const wrapped = new Error(`${error instanceof Error ? error.message : String(error)}\nstatus=${detail.status} signal=${detail.signal}\nstdout=${stdout ?? ''}\nstderr=${stderr ?? ''}`)
      Object.assign(wrapped, { status: detail.status, signal: detail.signal, stdout, stderr })
      throw wrapped
    }
    // Subsequent README routes run in the shell environment the person exported.
    env['PATH'] = `${runtimeBin}:${bin}:${process.env['PATH'] ?? ''}`
    return output
  }
  const close = async () => {
    try {
      if (await releaseFingerprint(release.directory) !== release.fingerprint) {
        throw new Error('Shared scratch release changed during install test')
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  return { root, home, folder, env, execute, close }
}
