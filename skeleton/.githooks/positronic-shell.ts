import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const guidance = 'Stage named files with git add -- path/to/file and commit them with git commit -m "message" -- path/to/file.'
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/
const shell = /^(?:ba|da|k|z)?sh$/
const controls = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}'])
const simpleWrappers = new Set(['command', 'exec', 'env', 'nohup', 'time'])
const gitValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'])
const addFlags = new Set(['-n', '--dry-run', '-v', '--verbose', '-f', '--force', '--ignore-errors',
  '--ignore-missing', '--intent-to-add', '-N', '--refresh', '--renormalize', '--sparse', '--chmod=+x', '--chmod=-x'])
const commitValue = new Set(['--message', '--file', '--author', '--date', '--cleanup', '--trailer',
  '--reuse-message', '--reedit-message', '--template', '--fixup', '--squash'])

function segments(source: string): string[][] {
  const result: string[][] = []
  let command: string[] = []
  let word = ''
  let quote = ''
  let started = false
  const flush = () => {
    if (started) command.push(word)
    word = ''
    started = false
  }
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!
    if (char === '\\' && quote !== "'" && i + 1 < source.length) {
      const next = source[++i]!
      if (next !== '\n') {
        word += next
        started = true
      }
    } else if (quote) {
      if (char === quote) quote = ''
      else word += char
    } else if (char === "'" || char === '"') {
      quote = char
      started = true
    } else if (char === '#' && !started) {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++
    } else if ('\n;|&()'.includes(char)) {
      flush()
      if (command.length) result.push(command)
      command = []
    } else if (/\s/.test(char)) flush()
    else {
      word += char
      started = true
    }
  }
  flush()
  if (command.length) result.push(command)
  return result
}

function broadPath(path: string, cwd: string): boolean {
  if (!path || path.startsWith(':') || /[*?[\x60$]/.test(path)
    || path.endsWith('/') || path === '.' || path === '..'
  ) return true
  const entry = lstatSync(resolve(cwd, path), { throwIfNoEntry: false })
  if (entry) return entry.isDirectory()
  // A removed directory can still expand to several tracked files in the index.
  const tracked = spawnSync('git', ['--literal-pathspecs', 'ls-files', '-z', '--', path], {
    cwd, encoding: 'utf8', timeout: 3000,
  })
  const named = relative(cwd, resolve(cwd, path))
  return !tracked.stdout?.split('\0').includes(named)

}

function unsafeAdd(args: string[], cwd: string): boolean {
  let options = true
  let files = 0
  for (const arg of args) {
    if (options && arg === '--') options = false
    else if (options && arg.startsWith('-') && arg !== '-') {
      if (!addFlags.has(arg) && !/^-[nvfN]+$/.test(arg)) return true
    } else if (broadPath(arg, cwd)) return true
    else files++
  }
  return files === 0
}

function unsafeCommit(args: string[], cwd: string): boolean {
  let options = true
  let files = 0
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (options && arg === '--') options = false
    else if (options && arg.startsWith('--')) {
      const name = arg.split('=', 1)[0]!
      if (/^--(?:a(?:l|ll)?|include|interactive|patch|pathspec-from-file)$/.test(name)) return true
      if (commitValue.has(name) && !arg.includes('=')) i++
    } else if (options && arg.startsWith('-')) {
      for (const [index, flag] of [...arg.slice(1)].entries()) {
        if ('aip'.includes(flag)) return true
        if ('mFCctuS'.includes(flag)) {
          if (index === arg.length - 2 && !'uS'.includes(flag)) i++
          break
        }
      }
    } else if (broadPath(arg, cwd)) return true
    else files++
  }
  return files === 0 && !args.includes('--dry-run')
}

/** Checks direct shell commands, including command lists and literal shell -c invocations. */
export function shellRefusal(source: string, cwd: string, depth = 0): string | undefined {
  if (depth > 8) return
  let directory = cwd
  for (const segment of segments(source)) {
    const words = [...segment]
    while (words.length) {
      const head = words[0]!
      if (assignment.test(head) || controls.has(head) || simpleWrappers.has(basename(head))) words.shift()
      else if (['timeout', 'gtimeout'].includes(basename(head)) && /^\d/.test(words[1] ?? '')) words.splice(0, 2)
      else break
    }
    const executable = basename(words.shift() ?? '')
    if (executable === 'cd' && words[0]) {
      directory = resolve(directory, words[0] === '--' ? words[1] ?? '.' : words[0])
    } else if (shell.test(executable)) {
      const index = words.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg))
      if (index >= 0 && shellRefusal(words[index + 1] ?? '', directory, depth + 1)) return guidance
    } else if (executable === 'git' || executable === 'git-add' || executable === 'git-commit') {
      let target = directory
      if (executable === 'git') {
        while (words[0]?.startsWith('-')) {
          const arg = words.shift()!
          if (arg === '-C' || arg === '--work-tree') target = resolve(target, words.shift() ?? '.')
          else if (arg.startsWith('--work-tree=')) target = resolve(target, arg.slice('--work-tree='.length))
          else if (gitValue.has(arg)) words.shift()
        }
      }
      const verb = executable === 'git' ? words.shift() : executable.slice(4)
      if ((verb === 'add' && unsafeAdd(words, target)) || (verb === 'commit' && unsafeCommit(words, target))) return guidance
    }
  }
}

type Input = {
  cwd?: string
  command?: string
  tool_input?: { command?: string }
  toolCall?: { args?: { CommandLine?: string } }
}

async function main(adapter: string) {
  let data = ''
  for await (const chunk of process.stdin) data += String(chunk)
  const input = JSON.parse(data) as Input
  const command = input.tool_input?.command ?? input.command ?? input.toolCall?.args?.CommandLine
  const refusal = typeof command === 'string' ? shellRefusal(command, input.cwd ?? process.cwd()) : undefined
  if (adapter === 'cursor') console.log(JSON.stringify(refusal ? { permission: 'deny', agent_message: refusal } : { permission: 'allow' }))
  else if (adapter === 'copilot') console.log(JSON.stringify(refusal ? { permissionDecision: 'deny', permissionDecisionReason: refusal } : {}))
  else if (adapter === 'agy') console.log(JSON.stringify(refusal ? { decision: 'deny', reason: refusal } : {}))
  else if (refusal) {
    console.error(refusal)
    process.exitCode = 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2] ?? '')
}
