import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { machineLocks } from '../../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { boot } from '../../src/main.js'
import type { DaemonSession } from '../../src/main.js'

/**
 * A daemon booted through its real entry against two stub programs on PATH:
 * a `herdr` with a screen per pane, and a `codex` that answers only
 * `app-server`. The clock is the test's, and the machine's zone is New York, as
 * it was on the two nights the replays are taken from.
 */

type Pane = { screen: string; working: boolean; agent: boolean }
type World = {
  panes: Record<string, Pane>
  /** What a pane shows as soon as it starts. */
  fresh: Pane
  starts: { name: string; args: string[] }[]
  prompts: { to: string; text: string }[]
  account: unknown
  accountReads: number
  paneReads: number
  /** The models `codex` lists with their efforts; `null` fails the read. */
  models: Record<string, readonly string[]> | null
  defaultModel?: string
}

const STUB = String.raw`import { readFileSync, writeFileSync } from 'node:fs'
const path = process.env.LIMIT_WORLD
const world = JSON.parse(readFileSync(path, 'utf8'))
const save = () => writeFileSync(path, JSON.stringify(world))
const out = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const program = process.argv[2]
let args = process.argv.slice(3)
if (program === 'codex') {
  if (args[0] !== 'app-server') process.exit(64)
  let text = ''
  process.stdin.on('data', (chunk) => {
    text += chunk
    const lines = text.split('\n')
    text = lines.pop()
    for (const line of lines) {
      const message = JSON.parse(line)
      if (message.method === 'model/list') {
        out(world.models === null ? { id: message.id, error: { message: 'no list' } } : { id: message.id, result: { nextCursor: null,
          data: Object.entries(world.models).map(([model, efforts]) => ({ id: model, model, isDefault: model === world.defaultModel,
            supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' })) })) } })
        continue
      }
      if (message.method !== 'account/rateLimits/read') { if (message.id !== undefined) out({ id: message.id, result: {} }); continue }
      world.accountReads += 1
      save()
      out(world.account === null ? { id: message.id, error: { message: 'not signed in' } } : { id: message.id, result: world.account })
    }
  })
} else {
  if (args[0] === '--session') args = args.slice(2)
  const [area, action, target] = args
  const prefix = process.env.LIMIT_PANE_PREFIX ?? 'pane-'
  const named = (pane) => String(pane).startsWith(prefix) ? String(pane) : prefix + String(pane).replace(/^ws-/, '')
  if (area === 'workspace' && action === 'create') {
    const label = args[args.indexOf('--label') + 1]
    world.panes[named(label)] = { ...world.fresh }
    out({ result: { workspace: { workspace_id: 'ws-' + label }, root_pane: { pane_id: named(label) } } })
  } else if ((area === 'workspace' || area === 'pane') && action === 'close') {
    delete world.panes[named(target)]
    out({ result: {} })
  } else if (area === 'pane' && action === 'list') {
    out({ result: { panes: Object.keys(world.panes).map((pane_id) => ({ pane_id })) } })
  } else if (area === 'pane' && action === 'read') {
    world.paneReads += 1
    out({ result: { text: world.panes[target].screen } })
  } else if (area === 'agent' && action === 'start') {
    const separator = args.indexOf('--')
    world.starts.push({ name: target, args: separator < 0 ? [] : args.slice(separator + 1) })
    out({ result: {} })
  } else if (area === 'agent' && action === 'list') {
    out({ result: { agents: Object.keys(world.panes).filter((id) => world.panes[id].agent).map((id) => ({ name: id.slice(prefix.length) })) } })
  } else if (area === 'agent' && (action === 'get' || action === 'prompt')) {
    const pane = world.panes[named(target)]
    if (pane === undefined || !pane.agent) { process.stderr.write('no such agent\n'); process.exit(1) }
    if (action === 'prompt') world.prompts.push({ to: target, text: args[3] })
    out({ result: { agent: { name: target, agent_status: pane.working ? 'working' : 'idle' } } })
  } else out({ result: {} })
  save()
}
`

/** Two of the models Codex 0.179.0 lists, with the efforts it publishes for each. */
const MODELS = {
  'gpt-6.3-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  'gpt-5.5': ['low', 'medium', 'high', 'xhigh'],
}

export const BUSY: Pane = { screen: '• Working (12s • esc to interrupt)\n\n› Ask Codex to do anything', working: true, agent: true }

/** A Codex pane stopped by its limit, as recorded on 12 December 2026 with the face changed. */
export const codexLimit = (...face: readonly string[]): Pane => ({
  screen: [
    '• Ran pnpm exec vitest run',
    '',
    '■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit',
    ...face,
    '',
    '› Ask Codex to do anything',
    '',
    '  GPT-6-Luna high · Context 50% used · 5h 0% left · weekly 84% left · Main [default]',
    '  ← for agents · ? for shortcuts    ⚠ 5 warnings · f2 to view',
  ].join('\n'),
  working: false,
  agent: true,
})

/** A Claude pane whose turn ended: nothing runs, and its input row waits. */
export const CLAUDE_IDLE: Pane = {
  screen: ['● The first half is done.', '', '╭─────╮', '│ >   │', '╰─────╯'].join('\n'), working: false, agent: true,
}

export const account = (primary: { used: number; resetsAt: string }, weekly = 31) => ({
  ordinaryUsageAllowed: primary.used < 100,
  rateLimits: {
    primary: { usedPercent: primary.used, windowDurationMins: 300, resetsAt: Date.parse(primary.resetsAt) / 1000 },
    secondary: { usedPercent: weekly, windowDurationMins: 10_080, resetsAt: Date.parse('2026-12-17T09:00:00-05:00') / 1000 },
    rateLimitReachedType: primary.used < 100 ? null : 'rate_limit_reached',
  },
})

export async function limitDaemon(name: string, options: { readonly at: string; readonly pools?: Record<string, unknown>; readonly kind?: 'codex' | 'claude'; readonly byClass?: Record<string, unknown>; readonly panePrefix?: string }) {
  const scratch = await mkdtemp(join(tmpdir(), `positronic-limit-${name}-`))
  const [home, folder, state, bin, codexHome] = ['home', 'instance', 'state', 'bin', 'codex'].map((part) => join(scratch, part)) as [string, string, string, string, string]
  const control = join(state, 'positronic', 'nova', 'control')
  const worldPath = join(scratch, 'world.json')
  const stub = join(scratch, 'stub.mjs')
  await Promise.all([home, folder, bin, codexHome, control].map((path) => mkdir(path, { recursive: true })))
  const start: World = { panes: {}, fresh: BUSY, starts: [], prompts: [], account: null, accountReads: 0, paneReads: 0, models: MODELS, defaultModel: 'gpt-5.5' }
  await Promise.all([writeFile(worldPath, JSON.stringify(start)), writeFile(stub, STUB)])
  for (const program of ['herdr', 'codex', 'claude', 'gh', 'systemctl']) {
    await writeFile(join(bin, program), `#!/bin/sh\nexec "${process.execPath}" "${stub}" ${program} "$@"\n`)
    await chmod(join(bin, program), 0o755)
  }

  // A Codex row is held until Codex trusts its folder.
  await mkdir(join(home, '.codex'))
  for (const path of [codexHome, join(home, '.codex')]) await writeFile(join(path, 'config.toml'), `[projects."${folder}"]\ntrust_level = "trusted"\n`)

  const answers = ['nova', folder, options.kind ?? 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  // The outage replays need room for a full row after the pool resets.
  config.lanes.push({ name: 'night', at: '23:00', on: true, concurrency: 4 })
  const kind = options.kind ?? 'codex'
  config.taskAgents = { default: { kind, pool: kind }, byClass: (options.byClass ?? {}) as NonNullable<typeof config.taskAgents>['byClass'] }
  if (options.pools !== undefined) config.pools = options.pools as NonNullable<typeof config.pools>
  await writeConfig(config)

  // The Herdr calls and the row locks read the process environment: keep both in the scratch folder.
  const changed = { PATH: `${bin}:${process.env['PATH'] ?? ''}`, LIMIT_WORLD: worldPath, XDG_STATE_HOME: state, TZ: 'America/New_York' }
  const env = {
    ...changed, HOME: home, CODEX_HOME: codexHome, TMPDIR: tmpdir(),
    XDG_CONFIG_HOME: join(scratch, 'config'), XDG_DATA_HOME: join(scratch, 'data'),
    XDG_CACHE_HOME: join(scratch, 'cache'), XDG_RUNTIME_DIR: join(scratch, 'runtime'),
    ...(options.panePrefix === undefined ? {} : { LIMIT_PANE_PREFIX: options.panePrefix }),
  }
  const prior = Object.fromEntries(Object.keys(changed).map((key) => [key, process.env[key]]))
  Object.assign(process.env, changed)

  let now = Date.parse(options.at)
  const open = (run = name) => boot(['--config', folder, '--lane', 'night', '--run', run], { ...changed, HOME: home, CODEX_HOME: codexHome }, {
    locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
    now: () => now,
  })
  const world = async () => JSON.parse(await readFile(worldPath, 'utf8')) as World
  let rows = 0
  return {
    open, world, folder, home, state, codexHome, env, control,
    async change(edit: (world: World) => void) {
      const current = await world()
      edit(current)
      await writeFile(worldPath, JSON.stringify(current))
    },
    async add(id: string, extra: Record<string, unknown> = {}) {
      rows += 1
      await writeFile(join(control, `${String(rows).padStart(3, '0')}-${id}.json`), JSON.stringify({
        kind: 'add', runId: name, origin: { kind: 'human', via: 'cli' },
        task: { id, budget: 5, minutes: 360, lock: null, cwd: folder, brief: `Work on ${id}.`, ...extra },
      }))
    },
    /** The clock a session opened now would read. */
    setClock(at: number) { now = at },
    /** One pass of the daemon's loop, at a wall time. */
    async tick(session: DaemonSession, at: string | number) {
      now = typeof at === 'string' ? Date.parse(at) : at
      await session.readInputs()
      await session.observeTasks()
      await session.dispatch(await session.nextDecision())
      return session.state
    },
    async events(session: DaemonSession) { return session.log.events() },
    async close() {
      for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value
      await rm(scratch, { recursive: true, force: true })
    },
  }
}
