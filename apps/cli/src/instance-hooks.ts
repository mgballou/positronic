import { access, chmod, constants, mkdir, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { readMetadata, replaceFile } from '@positronic/runtime'
import { shellQuote } from './chat.js'
import type { Command } from './command.js'

const shellPolicy = '.githooks/positronic-shell.ts'
const attributionPolicy = '.githooks/positronic-attribution.ts'
const marker = '# Managed by Positronic instance guards'
type ObjectMap = Record<string, unknown>

function object(value: unknown): ObjectMap {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected a JSON object')
  return value as ObjectMap
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected a JSON hook list')
  return value as unknown[]
}

async function write(folder: string, name: string, body: string) {
  const path = join(folder, name)
  if (await readMetadata([folder], path) === body) return
  await mkdir(dirname(path), { recursive: true })
  await replaceFile(path, body)
}

type Registration = {
  file: string
  command: string
  style: 'group' | 'flat' | 'cursor' | 'agy'
}

function registrations(): Registration[] {
  const policy = shellQuote(shellPolicy)
  return [
    { file: '.claude/settings.json', command: 'node "$CLAUDE_PROJECT_DIR/' + shellPolicy + '" claude', style: 'group' },
    { file: '.codex/hooks.json', command: 'node "$(git rev-parse --show-toplevel)/' + shellPolicy + '" codex', style: 'group' },
    { file: '.cursor/hooks.json', command: 'node ' + policy + ' cursor', style: 'cursor' },
    { file: '.github/hooks/positronic.json', command: 'node ' + policy + ' copilot', style: 'flat' },
    { file: '.agents/hooks.json', command: 'node ../' + shellPolicy + ' agy', style: 'agy' },
  ]
}

function installedHandler(value: unknown, command: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const hook = object(value)
  return hook['command'] === command
}

function register(document: ObjectMap, hook: Registration): boolean {
  const cursor = hook.style === 'cursor'
  const agy = hook.style === 'agy'
  const grouped = hook.style === 'group' || agy
  const section = agy ? 'positronic' : 'hooks'
  const event = cursor ? 'beforeShellExecution' : 'PreToolUse'
  const matcher = agy ? 'run_command' : 'Bash'
  const events = object(document[section] ?? {})
  const entries = list(events[event] ?? [])
  const handler = cursor || agy ? { command: hook.command } : { type: 'command', command: hook.command }
  const exists = entries.some(entry => {
    if (!grouped) return installedHandler(entry, hook.command)
    const group = object(entry)
    return group['matcher'] === matcher && list(group['hooks'] ?? []).some(h => installedHandler(h, hook.command))
  })
  if (!exists) {
    const entry = grouped ? { matcher, hooks: [handler] } : cursor ? handler : { ...handler, matcher }
    document[section] = { ...events, [event]: [...entries, entry] }
    if (cursor || hook.style === 'flat') document['version'] ??= 1
  }
  return !exists
}

const plugins = {
  '.pi/extensions/positronic-guards.ts': [
    "import { shellRefusal } from '../../.githooks/positronic-shell.ts'",
    "type Event = { toolName: string; input: { command?: string } }",
    "type Handler = (event: Event, context: { cwd: string }) => { block: true; reason: string } | undefined",
    "export default function positronic(pi: { on(event: 'tool_call', handler: Handler): void }) {",
    "  pi.on('tool_call', (event, context) => {",
    "    if (event.toolName !== 'bash' || typeof event.input.command !== 'string') return",
    "    const reason = shellRefusal(event.input.command, context.cwd)",
    "    if (reason) return { block: true, reason }",
    "  })",
    "}",
  ],
  '.opencode/plugins/positronic-guards/index.ts': [
    "import { Plugin } from '@opencode/plugin'",
    "import { shellRefusal } from '../../../.githooks/positronic-shell.ts'",
    "const check = (tool: string, args: { command?: string; workdir?: string }, cwd: string) => {",
    "  if (tool !== 'bash' || typeof args.command !== 'string') return",
    "  const reason = shellRefusal(args.command, args.workdir ?? cwd)",
    "  if (reason) throw new Error(reason)",
    "}",
    "export default {",
    "  ...Plugin.define({ id: 'positronic.guards', async setup(ctx) {",
    "    await ctx.tool.hook('execute.before', event => {",
    "      check(event.tool, event.input as { command?: string; workdir?: string }, process.cwd())",
    "    })",
    "  } }),",
    "  async server({ directory }: { directory: string }) {",
    "    return { 'tool.execute.before': async ({ tool }: { tool: string }, { args }: { args: { command?: string; workdir?: string } }) => check(tool, args, directory) }",
    "  },",
    "}",
  ],
  '.opencode/plugins/positronic-guards-v1.ts': [
    "import { shellRefusal } from '../../.githooks/positronic-shell.ts'",
    "export const PositronicGuards = async ({ directory }: { directory: string }) => ({",
    "  'tool.execute.before': async ({ tool }: { tool: string }, { args }: { args: { command?: string; workdir?: string } }) => {",
    "    if (tool !== 'bash' || typeof args.command !== 'string') return",
    "    const reason = shellRefusal(args.command, args.workdir ?? directory)",
    "    if (reason) throw new Error(reason)",
    "  },",
    "})",
  ],
} satisfies Record<string, string[]>

async function gitHookPaths(folder: string, run: Command) {
  // A legacy instance may have no repository. Never configure its parent repository.
  let root: string
  try { root = run('git', ['rev-parse', '--show-toplevel'], folder).trim() } catch { return }
  if (resolve(root) !== await realpath(folder)) return
  const gitDir = run('git', ['rev-parse', '--absolute-git-dir'], folder).trim()
  const active = run('git', ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], folder).trim()
  // Worktree config keeps a linked instance from diverting the hooks of sibling checkouts.
  const config = run('git', ['config', '--null', '--list'], folder).split('\0')
  const worktreeConfig = config.filter(entry => entry.startsWith('extensions.worktreeconfig\n')).at(-1)
  const extended = /^extensions\.worktreeconfig\n(?:true|yes|on|1)$/i.test(worktreeConfig ?? '')
  const needsMigration = !extended && config.some(entry => entry.startsWith('core.worktree\n') ||
    /^core\.bare\n(?:true|yes|on|1)$/i.test(entry))
  return { active, managed: join(gitDir, 'positronic-hooks'), extended, needsMigration }
}

async function executable(path: string): Promise<boolean> {
  return access(path, constants.X_OK).then(() => true, () => false)
}

async function armGit(folder: string, run: Command) {
  const paths = await gitHookPaths(folder, run)
  if (!paths) return
  const { active, managed, extended, needsMigration } = paths
  if (needsMigration) return
  await mkdir(managed, { recursive: true })
  const record = 'previous-path'
  const inherited = basename(active) === 'positronic-hooks'
    && (await readMetadata([active], join(active, 'commit-msg')))?.includes(marker)
  const previous = active === managed || inherited
    ? await readMetadata([active], join(active, record))
    : active
  if (!previous || !previous.startsWith('/')) throw new Error('cannot locate the prior Git hooks directory')
  await write(managed, record, previous)
  const entries = await readdir(previous, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  })
  const names = new Set(['commit-msg', ...entries
    .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && /^[a-z][a-z-]*$/.test(entry.name))
    .map(entry => entry.name)])
  for (const name of names) {
    const prior = shellQuote(join(previous, name))
    const guard = name === 'commit-msg'
      ? 'node ' + shellQuote(attributionPolicy) + ' "$1" || exit $?\n'
      : ''
    // The existing hook runs first and may normalize or rewrite the message.
    await write(managed, name, '#!/bin/sh\n' + marker + '\n'
      + 'if [ -x ' + prior + ' ]; then\n'
      + (name === 'commit-msg' ? '  ' + prior + ' "$@" || exit $?\n' : '  exec ' + prior + ' "$@"\n')
      + 'fi\n' + guard)
    await chmod(join(managed, name), 0o755)
  }
  if (active !== managed) {
    if (!extended) run('git', ['config', '--local', 'extensions.worktreeConfig', 'true'], folder)
    run('git', ['config', '--worktree', 'core.hooksPath', managed], folder)
  }
}

export async function installInstanceHooks(folder: string, packaged: string, run: Command): Promise<void> {
  const source = join(packaged, 'skeleton')
  for (const file of [shellPolicy, attributionPolicy]) {
    const body = await readMetadata([source], join(source, file))
    if (body === null) throw new Error('Release is missing the instance guard ' + basename(file))
    await write(folder, file, body)
  }
  for (const hook of registrations()) {
    const raw = await readMetadata([folder], join(folder, hook.file))
    const settings = raw === null ? {} : object(JSON.parse(raw))
    if (register(settings, hook)) await write(folder, hook.file, JSON.stringify(settings, null, 2) + '\n')
  }
  for (const [file, lines] of Object.entries(plugins)) {
    const raw = await readMetadata([folder], join(folder, file))
    const header = '// Managed by Positronic instance guards\n'
    if (raw === null || raw.startsWith(header)) await write(folder, file, header + lines.join('\n') + '\n')
  }
  await armGit(folder, run)
}

export async function instanceHookProblems(folder: string, run: Command): Promise<string[]> {
  const problems: string[] = []
  for (const file of [shellPolicy, attributionPolicy]) {
    if (await readMetadata([folder], join(folder, file)) === null) problems.push(file + ' is missing')
  }
  const paths = await gitHookPaths(folder, run)
  if (!paths) problems.push('no instance Git repository; initialize Git in this folder first')
  else if (paths.needsMigration) problems.push('enable Git worktree config and migrate core.worktree or core.bare before applying the upgrade')
  else if (paths.active !== paths.managed ||
    !(await readMetadata([paths.managed], join(paths.managed, 'commit-msg')))?.includes(marker) ||
    !await executable(join(paths.managed, 'commit-msg'))) problems.push('the Git commit message guard is inactive')
  for (const hook of registrations()) {
    const raw = await readMetadata([folder], join(folder, hook.file))
    try {
      const settings = raw === null ? {} : object(JSON.parse(raw))
      if (register(settings, hook)) problems.push(hook.file + ' lacks the shell guard')
      else if (settings['disableAllHooks'] === true || settings['allowManagedHooksOnly'] === true ||
        (hook.style === 'agy' && object(settings['positronic'])['enabled'] === false)) {
        problems.push(hook.file + ' disables the project shell guard')
      }
    } catch {
      problems.push(hook.file + ' needs repair before it can load the shell guard')
    }
  }
  for (const file of Object.keys(plugins)) {
    if (!(await readMetadata([folder], join(folder, file)))?.startsWith('// Managed by Positronic instance guards\n')) {
      problems.push(file + ' lacks the shell guard')
    }
  }
  return problems
}
