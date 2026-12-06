import { chmod, cp, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { absPath, dollars, instant, mins, paneId, runId, taskId } from '../packages/deciding/src/index.js'
import type { EventDraft, Task } from '../packages/deciding/src/index.js'
import { createFile, repository } from '../packages/runtime/src/index.js'
import { FileEventLog } from '../packages/store/src/index.js'

import type { InstallConfig } from '../apps/cli/src/install-config.js'

export type Mismatch = 'hash' | 'status'
export const runName = 'shadow-run'
export const checks = [
  { kind: 'self-check' as const, name: 'fixture check', result: 'passed' as const },
  { kind: 'full-flow' as const, name: 'fixture flow', result: 'passed' as const },
]

export function paths(root: string) {
  const home = join(root, 'home')
  return {
    root, home, source: join(root, 'source'), instance: join(root, 'instance'), backup: join(root, 'backup'),
    state: join(home, '.local/state/positronic/shadow'),
    machine: join(home, '.local/state/positronic/machine'),
    staged: join(root, 'disabled-jobs'), calls: join(root, 'external-calls.jsonl'),
    bin: join(root, 'bin'),
  }
}
export type Scenario = ReturnType<typeof paths>

export async function put(path: string, value: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  if (!await createFile(path, value)) throw new Error(`fixture path already exists: ${path}`)
}

export function fixtureConfig(p: Scenario): InstallConfig {
  return {
    name: 'shadow', folder: p.instance, session: 'shadow', chat: { harness: 'codex' }, tasks: { harnesses: ['codex'] },
    lanes: [{ name: 'night', at: '23:00', until: '07:00', on: false }],
    recall: false, seeds: { rate: 1, ceiling: 1 },
    roots: Object.fromEntries(['claude', 'cursor', 'copilot', 'codex', 'pi', 'opencode']
      .map(name => [name, join(p.home, 'roots', name)])) as InstallConfig['roots'],
    scope: { repos: [p.instance], recall: join(p.instance, 'recall'), vault: join(p.instance, 'vault') },
  }
}

export async function prepare(root: string, mismatch?: Mismatch): Promise<Scenario> {
  const p = paths(root)
  await mkdir(root, { recursive: true })
  await put(join(p.source, 'positronic.config.json'), `${JSON.stringify(fixtureConfig(p), null, 2)}\n`)
  const rows = ['abandoned-row', 'completed-row', 'pending-row'].map(id => ({
    id, budget: 1, minutes: 10, lock: null, cwd: p.instance, brief: `Synthetic ${id}.`,
    ...(id === 'pending-row' ? { preconditions: [{ kind: 'after' as const, tasks: ['completed-row'] }] } : {}),
  }))
  await repository('laneQueue').write(join(p.source, 'queue.json'), { rows })
  await put(join(p.source, 'vault/note.md'), 'Synthetic vault note; no live material.\n')
  await put(join(p.source, 'vault/bytes.bin'), new Uint8Array([0, 255, 13, 10, 128]))
  await put(join(p.source, 'skills/example/SKILL.md'), 'Synthetic skill; no external actions.\n')
  const now = new Date()
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23))
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1)
  await put(join(p.source, 'scheduler-inventory.json'), `${JSON.stringify({
    lane: 'night', enabled: true, zone: 'UTC', recurrence: 'daily', at: '23:00', nextDue: next.toISOString(),
    note: 'Synthetic old scheduler inventory; no host job is installed.',
  }, null, 2)}\n`)
  await put(join(p.source, 'var/inbox/note.json'), '{"text":"synthetic intake"}\n')
  await mkdir(join(p.source, 'var/sentinels'), { recursive: true })
  await repository('sentinel').write(join(p.source, 'var/sentinels/completed-row.json'), {
    task: 'completed-row', finished_at: new Date().toISOString(), elapsed_minutes: 1,
    status: 'done', outcome: 'Synthetic completion.', next: null, produced: [],
    checks: checks.map(check => ({ ...check, evidence: 'Synthetic migration fixture only.' })),
  })
  const tasks: Task[] = rows.map(({ preconditions, ...row }) => ({
    ...row, id: taskId(row.id), budget: dollars(row.budget), minutes: mins(row.minutes), cwd: absPath(p.instance),
    ...(preconditions === undefined ? {} : { preconditions: [{ kind: 'after' as const, tasks: [taskId('completed-row')] }] }),
  }))
  await seedLog(p, tasks, mismatch)
  await cp(p.source, p.instance, { recursive: true, errorOnExist: true, force: false })
  await cp(p.source, p.backup, { recursive: true, errorOnExist: true, force: false })
  await mkdir(p.machine, { recursive: true })
  await repository('instanceList').write(join(p.machine, 'instances.json'), { instances: [{
    name: 'other', folder: join(root, 'other-instance'), session: 'other',
    socket: join(p.home, '.config/herdr/sessions/other/herdr.sock'), chatRole: 'other', asks: { from: [] },
  }] })
  await installStubs(p)
  return p
}

async function seedLog(p: Scenario, tasks: Task[], mismatch?: Mismatch): Promise<void> {
  const log = await FileEventLog.open(absPath(join(p.source, 'var')), runId(runName))
  const base = { at: instant(Date.now()), origin: { kind: 'schedule' as const }, causedBy: null }
  const events: EventDraft[] = [
    { ...base, kind: 'run.started' },
    { ...base, kind: 'queue.loaded', tasks },
    { ...base, kind: 'task.started', task: taskId('completed-row'), pane: paneId('synthetic:completed') },
    // The first cutover needs a drained source, so no row is left running: the status probe abandons the completed row instead.
    ...(mismatch === 'status'
      ? [{ ...base, kind: 'task.abandoned' as const, task: taskId('completed-row'), why: 'pane-closed' as const, lastSignal: { kind: 'went-working' as const, at: base.at } }]
      : [{
        ...base, kind: 'sentinel.seen' as const, task: taskId('completed-row'), seenAt: base.at,
        outcome: 'Synthetic completion.', next: null, checks,
      }]),
    { ...base, kind: 'task.started', task: taskId('abandoned-row'), pane: paneId('synthetic:abandoned') },
    { ...base, kind: 'task.abandoned', task: taskId('abandoned-row'), why: 'pane-closed', lastSignal: { kind: 'went-working', at: base.at } },
  ]
  try { for (const event of events) await log.append(event) } finally { await log.close() }
}

async function installStubs(p: Scenario): Promise<void> {
  // The child CLI gets these instead of the host's services or sockets. Any
  // accidental enable/start/dispatch is refused and recorded, never executed.
  for (const name of ['herdr', 'systemctl', 'launchctl', 'loginctl']) {
    const path = join(p.bin, name)
    await put(path, `#!${process.execPath}\nconst fs = require('node:fs');\n` +
      `const args = process.argv.slice(2);\n` +
      `fs.appendFileSync(${JSON.stringify(p.calls)}, JSON.stringify({name:${JSON.stringify(name)},args})+'\\n');\n` +
      `if (${JSON.stringify(name)} === 'systemctl' && args.join(' ') === '--user daemon-reload') process.exit(0);\n` +
      `process.stderr.write('shadow fixture refuses external command\\n'); process.exit(1);\n`)
    await chmod(path, 0o755)
  }
}
