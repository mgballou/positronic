import { createHash } from 'node:crypto'
import { relative } from 'node:path/posix'

import { CHECKOUT_GIT_NAMES, SHARED_GIT_NAMES } from '@positronic/runtime'

import type { HostConfig } from './config.js'
import type { LocalCheckout } from './eligibility.js'
import { pathWord, quote } from './transport.js'
import type { Shell } from './transport.js'

export const CLONE_TIMEOUT_MS = 5 * 60_000

/** Where one row's work lives under a host's work root. */
export function rowPaths(host: HostConfig, instance: string, task: string, origin: string) {
  const repo = origin.replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).at(-1)!.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^\.+/, '')
  const slug = `${repo || 'repo'}-${createHash('sha256').update(origin).digest('hex').slice(0, 8)}`
  const root = host.workRoot!
  return {
    checkout: `${root}/checkouts/${slug}/${task}`,
    sentinel: `${root}/sentinels/${instance}/${task}.json`,
  }
}

export type Prepared = {
  /** All four are absolute paths on the host. */
  readonly cwd: string
  readonly sentinel: string
  readonly claudeConfigDir: string
  readonly codexHome: string
}

/** git on the host never asks a question. */
const QUIET_GIT = "export GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes'"

/**
 * Make or update the row's checkout on the host from `origin`, on the row's
 * branch. A checkout that cannot fast-forward is left as it is and the start
 * fails. A sentinel from an earlier run is moved aside, never removed.
 */
export function prepareCheckout(shell: Shell, host: HostConfig, instance: string, task: string, local: LocalCheckout): Prepared {
  const paths = rowPaths(host, instance, task, local.origin)
  const script = [
    'set -e',
    QUIET_GIT,
    `dir=${pathWord(paths.checkout)}; sentinel=${pathWord(paths.sentinel)}`,
    `claude=${pathWord(host.claudeConfigDir!)}; codex=${pathWord(host.codexHome!)}`,
    'mkdir -p "$claude" "$codex" "$(dirname "$sentinel")" "$(dirname "$dir")"',
    'if [ -f "$sentinel" ]; then mv "$sentinel" "$sentinel.prior-$$"; fi',
    `if [ ! -e "$dir/.git" ]; then git clone -q -- ${quote(local.origin)} "$dir"; fi`,
    'git -C "$dir" fetch -q origin',
    `git -C "$dir" checkout -q ${quote(local.branch)}`,
    `git -C "$dir" merge -q --ff-only ${quote(`origin/${local.branch}`)}`,
    `cd "$dir"/${quote(local.prefix)}`,
    'pwd -P',
    'printf \'%s\\n\' "$sentinel" "$claude" "$codex"',
  ].join('\n')
  const lines = shell(host, script, CLONE_TIMEOUT_MS).replace(/\n$/, '').split('\n').slice(-4)
  const [cwd, sentinel, claudeConfigDir, codexHome] = lines
  if (lines.length !== 4 || lines.some((line) => !line.startsWith('/'))) {
    throw new Error(`host ${host.name} did not report the paths of the checkout it made`)
  }
  return { cwd: cwd!, sentinel: sentinel!, claudeConfigDir: claudeConfigDir!, codexHome: codexHome! }
}

/** Set Claude's folder-trust bit in the agent's own config folder, as the local start does. */
const CLAUDE_TRUST = [
  "const fs = require('fs')",
  'const [file, folder] = process.argv.slice(1)',
  'let state = {}',
  "try { state = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }",
  'state.projects = { ...state.projects }',
  'state.projects[folder] = { ...state.projects[folder], hasTrustDialogAccepted: true }',
  "fs.writeFileSync(file + '.positronic', JSON.stringify(state, null, 2) + '\\n', { mode: 0o600 })",
  "fs.renameSync(file + '.positronic', file)",
].join('\n')

export function trustFolder(shell: Shell, host: HostConfig, kind: 'claude' | 'codex', prepared: Prepared): void {
  if (kind === 'claude') {
    shell(host, `node -e ${quote(CLAUDE_TRUST)} ${quote(`${prepared.claudeConfigDir}/.claude.json`)} ${quote(prepared.cwd)}`)
    return
  }
  const file = quote(`${prepared.codexHome}/config.toml`)
  const header = quote(`[projects.${JSON.stringify(prepared.cwd)}]`)
  shell(host, `grep -qF -- ${header} ${file} 2>/dev/null || printf '\\n%s\\ntrust_level = "trusted"\\n' ${header} >> ${file}`)
}

/**
 * The `--add-dir` grants a Codex agent needs on the host: the git paths its own
 * checkout writes, relative to its folder so the typed launch line stays short,
 * and the folder its sentinel goes in.
 */
export function codexGrants(shell: Shell, host: HostConfig, prepared: Prepared): string[] {
  const output = shell(host, `cd ${quote(prepared.cwd)} && git rev-parse --git-common-dir --git-dir && pwd -P`)
  const [common, own] = output.trim().split('\n')
  if (common === undefined || own === undefined) return []
  const near = (folder: string, name: string): string => {
    const path = folder.startsWith('/') ? `${folder}/${name}` : `${prepared.cwd}/${folder}/${name}`
    return relative(prepared.cwd, path)
  }
  const paths = [...new Set([
    ...SHARED_GIT_NAMES.map((name) => near(common, name)),
    ...CHECKOUT_GIT_NAMES.map((name) => near(own, name)),
    prepared.sentinel.slice(0, prepared.sentinel.lastIndexOf('/')),
  ])]
  return paths.flatMap((path) => ['--add-dir', path])
}

/** The launch arguments without this machine's folder grants. Any other path here is refused. */
export function portableArgs(args: readonly string[]): string[] {
  const kept: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === '--add-dir') { index += 1; continue }
    if (arg.startsWith('--add-dir=')) continue
    if (/^(?:\/|~\/)|=(?:\/|~\/)/.test(arg)) throw new Error('a launch argument names a path on this machine, so the row cannot start on another host')
    kept.push(arg)
  }
  return kept
}
