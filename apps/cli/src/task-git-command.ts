import { relative, resolve } from 'node:path'
import { cleanGitDiagnostic, pushWorkspace } from '@positronic/runtime'
import { command } from './command.js'
import { commitFiles, refuseRestored } from './commit.js'
import { commandUsage } from './help.js'

const usage = (verb: 'commit' | 'push' | 'pr') => ({ code: 2, stdout: '', stderr: commandUsage(verb) + '\n' })
const success = (text: string) => ({ code: 0, stdout: text.trimEnd() + '\n', stderr: '' })

async function commit(branch: string, message: string, files: string[]) {
  const root = command('git', ['rev-parse', '--show-toplevel']).replace(/\n$/, '')
  const paths = files.map(file => relative(root, resolve(file)))
  if (paths.some(path => !path)) return usage('commit')
  // A literal pathspec still expands a directory. Require an exact file match.
  const listed = command('git', ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--others',
    '--exclude-standard', '--', ...paths], root).split('\0')
  const stagedDeletions = command('git', ['--literal-pathspecs', 'diff', '--cached', '--no-renames',
    '--diff-filter=D', '--name-only', '-z', '--', ...paths], root).split('\0')
  if (paths.some(path => !listed.includes(path) && !stagedDeletions.includes(path))) return usage('commit')
  // Unstaged deletions count too: a hook can restore one before the unsigned retry.
  const deletions = command('git', ['--literal-pathspecs', 'diff-files', '--no-renames',
    '--diff-filter=D', '--name-only', '-z', '--', ...paths], root).split('\0').concat(stagedDeletions)
  const deleted = paths.filter(path => deletions.includes(path))
  // Check before intent-to-add, which would replace a staged deletion.
  refuseRestored(deleted, root)
  const presentInListing = paths.filter(path => listed.includes(path))
  if (presentInListing.length) {
    command('git', ['--literal-pathspecs', 'add', '--intent-to-add', '--', ...presentInListing], root)
  }
  const event = await commitFiles(branch, message, paths, deleted, root)
  return success(event ? JSON.stringify(event) : 'committed')
}

function openDraft(branch: string, title: string, file: string) {
  const url = command('git', ['remote', 'get-url', '--push', '--all', 'origin']).trim()
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([\w-]+\/[\w.-]+?)(?:\.git)?$/.exec(url)?.[1]
  if (!repo) throw new Error('Expected one GitHub origin')
  const gh = (...args: string[]) => command('gh', ['pr', ...args, '--repo', 'github.com/' + repo], process.cwd(),
    { ...process.env, GH_PROMPT_DISABLED: '1' })
  const found: unknown = JSON.parse(gh('list', '--state', 'open', '--head', branch, '--json', 'number,isCrossRepository'))
  if (!Array.isArray(found) || found.some(pr => typeof pr.isCrossRepository !== 'boolean' || !Number.isSafeInteger(pr.number))) {
    throw new Error('Invalid pull request list')
  }
  const local = found.filter(pr => !pr.isCrossRepository)
  if (local.length > 1) throw new Error('Multiple open pull requests for this branch')
  const action = local.length ? ['edit', String(local[0].number)] : ['create', '--draft', '--head', branch]
  return success(cleanGitDiagnostic(gh(...action, '--title', title, '--body-file', file)))
}

export async function taskGitCommand(args: string[]) {
  const [verb, option, value, separator, ...files] = args
  const committing = verb === 'commit' && option === '-m' && value?.trim() && separator === '--' && files.length
  const opening = verb === 'pr' && option === 'open' && value === '--title' && separator?.trim()
    && files.length === 2 && files[0] === '--body-file' && files[1]?.trim() && files[1] !== '-'
  if (!committing && !opening && !(verb === 'push' && args.length === 1)) return usage(verb === 'push' || verb === 'pr' ? verb : 'commit')
  try {
    const branch = command('git', ['symbolic-ref', 'HEAD']).trim().replace(/^refs\/heads\//, '')
    if (!branch) throw new Error('Expected a checked out branch')
    if (committing) return await commit(branch, value!, files)
    if (opening) return openDraft(branch, separator!, files[1]!)
    const result = await pushWorkspace(undefined, process.cwd(), branch)
    if ('detail' in result) throw new Error(result.detail)
    return success(result.kind)
  } catch (error) {
    return { code: 1, stdout: '', stderr: cleanGitDiagnostic(String(error)) + '\n' }
  }
}
