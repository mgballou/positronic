/** A Herdr stand-in for daemon entry-point tests; it records calls and finishes each prompted row by pushing its branch. */
export const fakeHerdrSource = String.raw`import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const args = process.argv.slice(2)
const command = args[0] === '--session' ? args.slice(2) : args
const root = process.env['POSITRONIC_FAKE_HERDR_ROOT']
if (root === undefined) throw new Error('fake Herdr root is missing')
const mapPath = join(root, 'workspaces.json')
const map = await readFile(mapPath, 'utf8').then((text) => JSON.parse(text) as {
  workspaces: Record<string, string>
  harnesses: Record<string, string>
}).catch(() => ({ workspaces: {}, harnesses: {} }))
const record = async (value: unknown) => appendFile(join(root, 'calls.jsonl'), JSON.stringify({ ...value as object, at: Date.now() }) + '\n')
const valueAfter = (name: string): string => {
  const index = command.indexOf(name)
  const value = command[index + 1]
  if (index < 0 || value === undefined) throw new Error('missing ' + name)
  return value
}
const json = (value: unknown) => process.stdout.write(JSON.stringify(value))

if (command[0] === 'workspace' && command[1] === 'create') {
  const name = valueAfter('--label')
  const cwd = valueAfter('--cwd')
  const pane = 'fake:' + name
  map.workspaces[name] = cwd
  await writeFile(mapPath, JSON.stringify(map))
  await record({ kind: 'workspace.create', name, cwd, pane })
  json({ result: { root_pane: { pane_id: pane }, workspace: { workspace_id: 'workspace:' + name } } })
} else if (command[0] === 'agent' && command[1] === 'start') {
  const name = command[2]
  if (name === undefined) throw new Error('missing agent name')
  const harness = valueAfter('--kind')
  map.harnesses[name] = harness
  await writeFile(mapPath, JSON.stringify(map))
  await record({ kind: 'agent.start', name, harness, args: command.slice(3) })
  json({ result: { started: true } })
} else if (command[0] === 'agent' && command[1] === 'list') {
  json({ result: { agents: Object.keys(map.harnesses).map((name) => ({ name, pane_id: 'fake:' + name, workspace_id: 'workspace:' + name })) } })
} else if (command[0] === 'workspace' && command[1] === 'list') {
  json({ result: { workspaces: Object.keys(map.workspaces).map((name) => ({ workspace_id: 'workspace:' + name, label: name })) } })
} else if (command[0] === 'agent' && command[1] === 'prompt') {
  const name = command[2]
  if (name === undefined) throw new Error('missing agent name')
  const cwd = map.workspaces[name]
  const harness = map.harnesses[name]
  if (cwd === undefined || harness === undefined) throw new Error('fake harness was not started')
  const harnessNames: Record<string, string> = {
    claude: 'claude-code', codex: 'codex', cursor: 'cursor', copilot: 'copilot', opencode: 'opencode',
  }
  const label = harnessNames[harness]
  if (label === undefined) throw new Error('unexpected harness ' + harness)
  const sentinelRoot = process.env['POSITRONIC_FAKE_SENTINELS']
  if (sentinelRoot === undefined) throw new Error('fake sentinel root is missing')
  await mkdir(sentinelRoot, { recursive: true })
  if (process.env['POSITRONIC_FAKE_MANUAL_SENTINEL'] === name) {
    await record({ kind: 'agent.prompt', name, harness: label })
    json({ result: { accepted: true } })
    process.exit(0)
  }
  await writeFile(join(cwd, 'unattended-start.txt'), label + '\n')
  if (process.env['POSITRONIC_FAKE_BROKEN_SENTINEL'] === name) {
    await writeFile(join(sentinelRoot, name + '.json'), '{ broken sentinel\n')
  } else await writeFile(join(sentinelRoot, name + '.json'), JSON.stringify({
    task: name,
    finished_at: new Date().toISOString(),
    elapsed_minutes: 0,
    status: 'done',
    outcome: 'Fake ' + label + ' harness completed the unattended-start request.',
    next: null,
    produced: [],
    checks: [
      { kind: 'self-check', name: 'verify the committed work', result: 'passed', evidence: 'the new file is committed and visible in the bare remote' },
      { kind: 'full-flow', name: 'write sentinel and push branch', result: 'passed', evidence: 'local bare remote contains the harness branch' },
    ],
  }) + '\n')
  execFileSync('git', ['-C', cwd, 'add', 'unattended-start.txt'], { stdio: 'ignore' })
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Fake Harness', '-c', 'user.email=fake@example.invalid', 'commit', '--no-gpg-sign', '-m', 'complete unattended start'], { stdio: 'ignore' })
  execFileSync('git', ['-C', cwd, 'push', 'origin', 'HEAD'], { stdio: 'ignore', timeout: 30_000 })
  await record({ kind: 'agent.prompt', name, harness: label, pushed: true })
  json({ result: { accepted: true } })
} else if (command[0] === 'workspace' && command[1] === 'close') {
  await record({ kind: 'workspace.close', workspace: command[2] })
  json({ result: { closed: true } })
} else if (command[0] === 'pane' && command[1] === 'list') {
  const panes = Object.keys(map.workspaces).map((name) => ({ pane_id: 'fake:' + name, workspace_id: 'workspace:' + name }))
  json({ result: { panes } })
} else if (command[0] === 'pane' && command[1] === 'read') {
  const pane = command[2]
  if (pane === undefined) throw new Error('missing pane id')
  const name = pane.slice('fake:'.length)
  const label = map.harnesses[name]
  if (label === undefined) throw new Error('pane has no harness')
  const screens = JSON.parse(process.env['POSITRONIC_FAKE_SCREENS'] ?? '{}') as Record<string, string>
  json({ result: { text: screens[label] ?? '' } })
} else {
  await record({ kind: 'unsupported', command })
  throw new Error('unsupported fake Herdr command: ' + command.join(' '))
}
`

