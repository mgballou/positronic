import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Event } from '../../../packages/deciding/src/index.js'
import { WRAP_UP_GRACE, agentFor, failedReview, finishesBy, instant, owesRecap, plannedMinutes, preconditionMet, preconditionsOf, queueRowLoadWhy, taskId } from '../../../packages/deciding/src/index.js'
import { deviceGate } from '../../../packages/deciding/src/device-gates.js'
import type { DeviceReading } from '../../../packages/deciding/src/device-gates.js'
import { effectiveCaps, schedulerCapacity } from '../../../packages/deciding/src/scheduler-caps.js'
import { ScheduledQueueSchema } from '../../../packages/records/src/index.js'
import type { ScheduledRow, WeeklySchedule } from '../../../packages/records/src/index.js'
import { weeklyPlannerFile, weeklyStateFile } from '../../../packages/runtime/src/weekly-files.js'
import type { Occurrence, ScheduledRun, ScheduleEvent, WeeklyState } from '../../../packages/runtime/src/weekly-files.js'
import { occurrences } from '../../../packages/runtime/src/weekly-clock.js'
import { laneRowRefusals, replaceFile } from '../../../packages/runtime/src/index.js'
import { readConfig, type InstallConfig } from '../../cli/src/install-config.js'
import { defaultLocksRoot, machineLocks, type HeldLock } from '../../../packages/locks/src/index.js'
import { claimInstance } from './claim.js'
import { eventFold } from './event-fold.js'
import { boot, stateRoot } from './main.js'
import type { BootDependencies, DaemonSession } from './main.js'
import { broughtWaitRefusals, taskFrom } from './inputs.js'
import { external, deviceReader, memoryElsewhere } from './device-health.js'
import { cleanupRunPane, idlePaneMB } from './run-pane-cleanup.js'
import { weeklyStatus } from './weekly-status.js'
import { PATH_HOLD_PREFIX } from './path-gate.js'
import { isCodexEffortHold } from '../../../packages/deciding/src/codex-effort.js'
import { MODEL_SERVER_HOLD } from './model-server.js'
import { isMissingFolderHold } from '../../../packages/deciding/src/missing-folder.js'
import { queueAdmissions } from './queue-admissions.js'
import { ReleaseRestart } from './release-restart.js'
import type { ReleaseCheck } from './release-restart.js'

export type WeeklyDependencies = {
  now?: () => number
  readDevice?: () => Promise<DeviceReading | null>
  offload?: () => Promise<void>
  sweep?: () => Promise<void>
  cleanup?: (pane: string, cwd: string | null) => Promise<string>
  notify: (body: string, id?: string) => Promise<void>
  /** Runs before each new titled run, never before a run that is resumed. */
  beforeRun?: () => Promise<ReleaseCheck>
  daemon?: BootDependencies
}
export type WeeklyOptions = {
  config: InstallConfig; lane: string; template: WeeklySchedule; queue: string; directory: string
  env: Readonly<Record<string, string | undefined>>; dependencies: WeeklyDependencies
}

/** The rows a run started, and the event that first brought each row in: the controller asks for both on every tick. */
const rowsIn = eventFold<Event, {
  readonly starts: Extract<Event, { readonly kind: 'task.started' }>[]
  readonly broughtBy: Map<string, 'queue.loaded' | 'queue.edited'>
}>(() => ({ starts: [], broughtBy: new Map() }), ({ starts, broughtBy }, event) => {
  if (event.kind === 'task.started') starts.push(event)
  const brought = event.kind === 'queue.loaded' ? event.tasks
    : event.kind === 'queue.edited' && event.outcome.kind === 'applied' && event.edit.kind === 'add' ? [event.edit.task] : []
  for (const { id } of brought) if (!broughtBy.has(id)) broughtBy.set(id, event.kind as 'queue.loaded' | 'queue.edited')
})

/** The one entry in `refusals` for a config that cannot be read; it goes once the config reads again. */
const CONFIG_UNREADABLE = JSON.stringify(['lane-setting-unreadable'])

/** One controller owns all titled run sessions, including work draining after a cutoff. */
export class WeeklyController {
  readonly sessions = new Map<string, DaemonSession>()
  readonly state: WeeklyState
  private readonly clock: () => number
  private sweepAt: number
  private windows: Occurrence[]
  private windowsAt: number
  private readonly measureDevice: (folder: string) => Promise<DeviceReading | null>
  private closed = false
  /** Why the lane may start nothing, as of its last read; null when it is on. */
  private hold: string | null = null
  private constructor(readonly options: WeeklyOptions, state: WeeklyState, private readonly claim: HeldLock) {
    this.state = state
    this.clock = options.dependencies.now ?? Date.now
    this.measureDevice = options.dependencies.readDevice ?? deviceReader(options.template, this.clock)
    this.sweepAt = this.clock() + 3600_000
    this.windowsAt = this.clock()
    this.windows = occurrences(options.template, this.windowsAt)
  }

  static async open(options: WeeklyOptions): Promise<WeeklyController> {
    const { config, dependencies, env, lane } = options
    const locks = dependencies.daemon?.locks ?? machineLocks({
      instance: config.name, root: defaultLocksRoot(env, env['HOME'] ?? homedir()),
    })
    // A lane firing between windows must not send the controller a schedule stop.
    const claim = await claimInstance(locks, config.name, lane, `weekly-${lane}`, {
      folder: join(stateRoot(env), config.name), now: dependencies.now ?? Date.now,
    }, { named: true, weeklyController: true })
    if ('kind' in claim) throw new Error('Weekly controller already running')
    let controller: WeeklyController | undefined
    try {
      await mkdir(options.directory, { recursive: true })
      const state = await weeklyStateFile.read(join(options.directory, 'state.json')) ?? { version: 1, rows: [], finished: [], running: [], panes: [], refusals: [], runs: [], history: [] }
      controller = new WeeklyController(options, state, claim)
      for (const run of state.runs.filter(run => !run.closed)) await controller.session(run)
      return controller
    } catch (error) {
      try { await controller?.closeSessions() } finally { await claim.release() }
      throw error
    }
  }

  async tick(): Promise<void> {
    if (this.closed) throw new Error('Weekly controller is closed')
    const now = this.clock()
    if (now - this.windowsAt >= 3600_000) {
      this.windows = occurrences(this.options.template, now)
      this.windowsAt = now
    }
    await this.ingest()
    for (const run of this.state.runs.filter(run => run.stopped === 'disk-low' && !run.diskChecked)) await this.diskStop(run)
    for (const run of this.state.runs.filter(run => run.alert !== null && !run.notified)) await this.ping(run, run.alert!)
    for (const run of this.state.runs.filter(run => !run.closed)) await this.observe(run)
    for (const run of this.state.runs.filter(run => !run.ended && now >= run.occurrence.end)) await this.end(run, 'window-ended')
    const window = this.windows.find(window => window.start <= now && now < window.end)
    // A lane can be switched off after the controller opened. That holds starts; running work keeps its health checks.
    const open = await this.laneOpen()
    if (window === undefined) await this.watchBetweenWindows()
    else if (!open) await this.watchWhileHeld(window)
    else {
      const run = this.state.runs.find(run => run.occurrence.key === window.key) ?? await this.startRun(window)
      if (run !== null && !run.ended) await this.fillAndStart(run)
    }
    for (const run of this.state.runs.filter(run => run.ended && !run.closed)) await this.settle(run)
    if (now >= this.sweepAt) {
      this.sweepAt = now + 3600_000
      try { await (this.options.dependencies.sweep?.() ?? this.sweep()) }
      catch (error) { await this.options.dependencies.notify(`Hourly pane sweep failed: ${String(error)}`) }
    }
    await this.save()
  }

  /** Whether the lane is off with every run it opened closed, so nothing is left to watch. */
  get drained(): boolean {
    return this.hold === 'lane-disabled' && this.state.runs.every(run => run.closed)
  }

  /** Read the lane's setting again; when it is off or unreadable, record why each waiting row is held. */
  private async laneOpen(): Promise<boolean> {
    try {
      const { lanes } = await readConfig(this.options.config.folder)
      this.hold = lanes.some(lane => lane.name === this.options.lane && lane.on) ? null : 'lane-disabled'
      this.state.refusals = this.state.refusals.filter(refusal => refusal.key !== CONFIG_UNREADABLE)
    } catch (error) {
      this.hold = 'lane-setting-unreadable'
      await this.refuse(CONFIG_UNREADABLE, 'positronic.config.json', `Lane setting unreadable: ${String(error)}`,
        `Lane ${this.options.lane} holds every start: ${join(this.options.config.folder, 'positronic.config.json')} cannot be read (${String(error)}). Running work continues.`)
    }
    if (this.hold === null) return true
    for (const row of this.state.rows) if (!this.started(row.id)) this.event(null, 'wait', this.hold, row.id)
    return false
  }

  /**
   * Check the device for the open window without starting a row. With the lane on, a new window's run also
   * covers work left from an earlier one; a held lane opens no run, so that work's own run is checked instead.
   */
  private async watchWhileHeld(window: Occurrence): Promise<void> {
    let run = this.state.runs.find(run => run.occurrence.key === window.key)
    if (run === undefined) {
      run = this.draining()
      if (run?.offloaded) {
        // Each window has one offload and one alert. A new window's run would bring its own; this work has to be given them.
        const { key } = run.occurrence
        if (this.state.history.some(event => event.run === key && event.action === 'offload' && event.at >= window.start)) return
        Object.assign(run, { offloaded: false, alert: null, alertId: undefined, notified: false, notifyAfter: 0 })
      }
    } else if (run.ended) return
    if (run !== undefined) await this.checkRunHealth(run, await this.session(run), window.end, window.key)
  }

  /** The latest run that still has work running. */
  private draining(): ScheduledRun | undefined {
    return this.state.runs.findLast(run => !run.closed && (this.sessions.get(run.occurrence.key)?.state.running.length ?? 0) > 0)
  }

  /** No window is open to check the device, so work still wrapping up is checked under its own run until its cutoff. */
  private async watchBetweenWindows(): Promise<void> {
    const run = this.draining()
    if (run !== undefined && !run.offloaded) await this.checkRunHealth(run, await this.session(run), run.occurrence.end + WRAP_UP_GRACE)
  }

  /** Open a new titled run, on the release its check names; null when the lane went off during that check. */
  private async startRun(window: Occurrence): Promise<ScheduledRun | null> {
    // A run that ended this tick with nothing left running lets go first, or windows that touch would never see an idle instance.
    for (const run of this.state.runs.filter(run => run.ended && !run.closed)) await this.settle(run)
    const check = await this.options.dependencies.beforeRun?.()
    try {
      if (!await this.laneOpen()) return null
      // Nothing about this run is saved yet, so the restarted scheduler opens it as new.
      if (check?.runtime !== undefined) throw new ReleaseRestart(check.runtime, check.note)
      const previous = this.state.runs.findLast(run => run.occurrence.end === window.start && run.stopped === null)
      const timers = { gpu: {}, load: previous?.timers.load, pressure: previous?.timers.pressure }
      const run: ScheduledRun = { occurrence: window, ended: false, closed: false, stopped: null, timers, loaded: [], cleaned: [], notified: false, offloaded: false, alert: null, notifyAfter: 0, diskChecked: false, diskPath: null }
      this.state.runs.push(run)
      await this.save() // durable claim before opening its event log
      await this.session(run, check?.note)
      return run
    } finally { await check?.release() }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try { await this.save() } finally {
      try { await this.closeSessions() } finally { await this.claim.release() }
    }
  }

  private async closeSessions(): Promise<void> {
    const results = await Promise.allSettled([...this.sessions.values()].map(session => session.close()))
    this.sessions.clear()
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  private event(run: ScheduledRun | null, action: ScheduleEvent['action'], reason: string, row: string | null = null, until: number | null = null, target: string | null = null): void {
    const key = run?.occurrence.key ?? `planner:${this.options.lane}`
    const last = this.state.history.findLast(event => event.run === key && event.row === row)
    if (last?.action === action && last.reason === reason && last.until === until && last.target === target) return
    this.state.history.push({ at: this.clock(), run: key, row, action, reason, until, target })
  }

  private async save(): Promise<void> {
    this.state.running = [...this.sessions.values()].flatMap(session => session.state.running.map(active => ({
      id: String(active.task.id), pool: active.pool ?? agentFor(active.task, session.state.taskAgents).pool ?? 'claude',
      gpu: this.state.rows.find(row => row.id === active.task.id)?.gpu === true,
    })))
    await weeklyStateFile.write(join(this.options.directory, 'state.json'), this.state)
    await replaceFile(join(this.options.directory, 'status.html'), weeklyStatus(this.state, this.clock()))
  }

  private async ingest(): Promise<void> {
    for (const refusal of this.state.refusals) refusal.active = false
    let input
    try {
      input = await weeklyPlannerFile.read(this.options.queue)
      if (input === null) throw new Error('Scheduled queue is missing')
    } catch (error) { await this.rejectPlannerRow(null, `Planner file unreadable: ${String(error)}`); return }
    const ids = new Set<string>()
    const duplicates = new Set<string>()
    const parsed = input.rows.map((raw, index) => {
      const result = ScheduledQueueSchema.shape.rows.element.safeParse(raw)
      if (result.success) {
        if (ids.has(result.data.id)) duplicates.add(result.data.id)
        ids.add(result.data.id)
      }
      return { result, index }
    })
    const valid: ScheduledRow[] = []
    for (const { result, index } of parsed) {
      if (!result.success) {
        await this.rejectPlannerRow(`row-${index + 1}`, `Invalid row: ${result.error.message}`)
        continue
      }
      const row = result.data
      const why = duplicates.has(row.id) ? 'Duplicate scheduled row ID' : !this.options.template.workTypes.includes(row.workType)
        ? `Unknown work type: ${row.workType}` : queueRowLoadWhy(row) ?? this.tooLong(row)
      if (why !== null) await this.rejectPlannerRow(row.id, why)
      else valid.push(row)
    }
    await this.merge(valid)
  }

  /** Why no window could ever start this row. Without it the row would wait and roll over for good. */
  private tooLong(row: ScheduledRow): string | null {
    const spans = this.windows.filter(window => window.workTypes.includes(row.workType)).map(window => window.end - window.start)
    const longest = Math.max(...spans), needs = plannedMinutes(taskFrom(row))
    // A row as long as its window would have to start in the window's first millisecond.
    if (spans.length === 0 || needs < longest || this.started(row.id)) return null
    return `Row needs ${needs / 60_000} minutes, and the longest ${row.workType} window is ${longest / 60_000}; plan it shorter than its window`
  }

  /** Merge by stable id: removing a row from the planner file never discards owed work. */
  private async merge(rows: readonly ScheduledRow[]): Promise<void> {
    const prior = new Map(this.state.rows.map(row => [row.id, row]))
    let taking = rows.filter(row => {
      const had = prior.get(row.id)
      return had === undefined || (JSON.stringify(had) !== JSON.stringify(row) && !this.started(row.id) && !this.state.runs.some(run => run.loaded.includes(row.id)))
    })
    const refused = new Map<string, string>()
    const sessions = [...this.sessions.values()]
    const run = {
      folder: this.options.config.folder,
      paths: sessions.flatMap(session => session.state.world.paths),
      underway: new Set(sessions.flatMap(session => session.state.running.map(active => String(active.task.id)))),
    }
    const waiting = (all: ReadonlyMap<string, ScheduledRow>) => [...all.values()].filter(row => !this.started(row.id))
    // Refusing a row takes its marker away from the rows behind it, so look again until nothing more is refused.
    // A tick that changes no row looks at nothing.
    while (taking.length > 0) {
      const next = new Map([...prior, ...taking.map(row => [row.id, row] as const)])
      const brought = await broughtWaitRefusals(waiting(prior), waiting(next), run)
      const bad = brought.filter(refusal => taking.some(row => row.id === refusal.row))
      if (bad.length === 0) break
      for (const refusal of bad) if (!refused.has(refusal.row)) refused.set(refusal.row, refusal.why)
      taking = taking.filter(row => !refused.has(row.id))
    }
    for (const row of rows) {
      const why = refused.get(row.id)
      if (why !== undefined) await this.rejectPlannerRow(row.id, why)
    }
    for (const row of taking) {
      const at = this.state.rows.findIndex(item => item.id === row.id)
      if (at === -1) this.state.rows.push(row)
      else this.state.rows[at] = row
    }
  }

  private async rejectPlannerRow(row: string | null, reason: string): Promise<void> {
    await this.refuse(JSON.stringify([row, reason]), row, reason,
      `Planner rejected ${row ?? 'file'}: ${reason}. Valid and previously accepted rows continue.`)
  }

  /** Record a refusal once, and send its alert until one delivery works. */
  private async refuse(key: string, row: string | null, reason: string, alert: string): Promise<void> {
    const now = this.clock(), run = `planner:${this.options.lane}`
    let refusal = this.state.refusals.find(refusal => refusal.key === key)
    if (refusal === undefined) {
      refusal = { key, row, reason, at: now, active: true, notified: false, notifyAfter: 0 }
      this.state.refusals.push(refusal)
      this.state.history.push({ at: now, run, row, action: 'rejected', reason, until: null, target: null })
    }
    refusal.active = true
    if (refusal.notified || now < refusal.notifyAfter) return
    refusal.alertId ??= randomUUID()
    refusal.notifyAfter = now + 60_000
    await this.save()
    try {
      await this.options.dependencies.notify(alert, refusal.alertId)
      refusal.notified = true
    } catch {
      this.state.history.push({ at: now, run, row, action: 'wait', reason: 'planner alert delivery failed; retry in one minute', until: refusal.notifyAfter, target: null })
    }
  }

  /** Started and not since put back: a row whose pane a usage limit ended may start again. */
  private started(id: string): boolean {
    return this.state.history.findLast(event => event.row === id && (event.action === 'started' || event.action === 'requeued'))?.action === 'started'
  }

  private async session(run: ScheduledRun, releaseNote?: string): Promise<DaemonSession> {
    const cached = this.sessions.get(run.occurrence.key)
    if (cached !== undefined) return cached
    const { config, dependencies, env, template, lane } = this.options
    const caps = effectiveCaps(template.caps, run.occurrence.capsException)
    const session = await boot(['--config', config.folder, '--lane', lane, '--run', `weekly-${lane}-${run.occurrence.key}`], env, {
      ...dependencies.daemon, now: this.clock, mayStart: () => this.laneOpen(), instanceClaim: 'shared', ...(releaseNote === undefined ? {} : { releaseNote }),
      scheduled: { title: run.occurrence.title, deadline: instant(run.occurrence.end), concurrency: caps.total,
        claimLane: `${lane}/${run.occurrence.key}`, poolCaps: caps.pools },
    })
    this.sessions.set(run.occurrence.key, session)
    // Recover the launch-to-sidecar crash window from the append-only daemon log.
    for (const id of session.state.started) if (!this.started(id)) this.event(run, 'started', 'recovered from run log', id)
    return session
  }

  private active() {
    return [...this.sessions.values()].flatMap(session => session.state.running.map(active => {
      const row = this.state.rows.find(row => row.id === active.task.id)
      const selected = agentFor(active.task, session.state.taskAgents)
      return { pool: active.pool ?? selected.pool ?? selected.kind ?? 'claude', lock: active.task.lock,
        cwd: active.task.cwd, resource: row?.resource, gpu: row?.gpu === true }
    }))
  }

  private async observe(run: ScheduledRun): Promise<void> {
    const session = await this.session(run)
    await session.readInputs()
    await session.observeTasks()
    for (const task of session.state.world.finished) if (!this.state.finished.includes(task)) this.state.finished.push(task)
    await this.rememberPanes(run, session)
    // Two windows can load one row; only the window that started it can put it back.
    for (const id of run.loaded) {
      const last = this.state.history.findLast(event => event.row === id && (event.action === 'started' || event.action === 'requeued'))
      if (last?.action === 'started' && last.run === run.occurrence.key && !session.state.started.some(task => task === id)) {
        this.event(run, 'requeued', 'usage limit ended its pane', id)
      }
    }
    // Human stop controls always stop starts; already running rows continue.
    if (!run.ended && session.state.stopped !== null) await this.end(run, 'control-stop')
    if (!run.ended && session.state.fault !== null) await this.stop(run, 'agent-fault')
    else if (run.ended && session.state.fault !== null) await this.ping(run, `Work in ended run ${run.occurrence.title} needs attention: ${session.state.fault.fault.kind}`)
    if (!run.ended && (session.state.runnerFaults?.length ?? 0) > 0) await this.stop(run, 'runner-unavailable')
  }

  private async fillAndStart(run: ScheduledRun): Promise<void> {
    const session = await this.session(run)
    const candidates = this.state.rows.filter(row => !this.started(row.id) && run.occurrence.workTypes.includes(row.workType))
    const prior = await session.log.events()
    const admitted = queueAdmissions(prior)
    const fresh = candidates.filter(row => {
      if (run.loaded.includes(row.id)) return false
      if (!admitted.has(row.id)) return true
      // A committed queue load can precede the scheduler's sidecar write.
      if (rowsIn(prior).broughtBy.get(row.id) === 'queue.loaded') run.loaded.push(row.id)
      return false
    })
    const rules = this.options.config.lanes.find(lane => lane.name === this.options.lane)!
    const refusals = laneRowRefusals(fresh, rules, [...admitted.values()])
    for (const [id, why] of refusals) this.event(run, 'rejected', why, id)
    const accepted = fresh.filter(row => !refusals.has(row.id))
    if (accepted.length > 0) {
      await session.log.append({ kind: 'queue.loaded', tasks: [...session.state.queue, ...accepted.map(taskFrom)], at: instant(this.clock()), origin: { kind: 'schedule' }, causedBy: null })
      run.loaded.push(...accepted.map(row => row.id))
      await session.readInputs()
    }
    if (!await this.checkRunHealth(run, session)) return
    for (const row of candidates) {
      if (run.ended) break
      if (!run.loaded.includes(row.id) || !session.state.queue.some(task => task.id === row.id)) continue
      const verdict = await this.tryRow(run, row, session)
      // GPU waits reserve the queue head only until their deadline. Other gates hold all starts.
      if (verdict === 'hold') break
    }
  }

  /** `window` names the open window when it is not the run's own, so that window's offload is recorded apart. */
  private async checkRunHealth(run: ScheduledRun, session: DaemonSession, end = run.occurrence.end, window: string | null = null): Promise<boolean> {
    const { template, config } = this.options
    // With another host to take rows, low memory here holds only the rows that would start here.
    const measured = await this.measureDevice(config.folder)
    const reading = session.hosts === undefined ? measured : memoryElsewhere(measured)
    const active = this.active()
    const gate = deviceGate({ now: this.clock(), end, row: '__run__', gpu: false,
      running: active.length, runningGpu: active.some(row => row.gpu), reading, policy: template.gates, timers: run.timers })
    run.timers = gate.timers
    const v = gate.verdict
    if (v.kind === 'offload') { run.diskPath = config.folder; await this.diskStop(run, window) }
    else if (v.kind === 'stop') await this.gateStop(run, v.reason)
    else if (v.kind === 'wait' || v.kind === 'skip') this.event(run, v.kind, v.reason, null, v.until)
    return v.kind === 'start'
  }

  /** Why the row's preconditions hold it, naming a review that has not passed, or null when every one is met. */
  private preconditionWait(task: ReturnType<typeof taskFrom>, session: DaemonSession, now: number): string | null {
    const current = session.state.world
    const world = { ...current, finished: [...current.finished, ...this.state.finished.map(taskId)] }
    let waiting: string | null = null
    for (const p of preconditionsOf(task)) {
      if (preconditionMet(p, p.kind === 'after-pass' ? current : world, instant(now))) continue
      const reason = p.kind === 'after-pass' ? failedReview(p.tasks, current) : undefined
      if (reason !== undefined) return reason
      waiting = 'precondition'
    }
    return waiting
  }

  private async tryRow(run: ScheduledRun, row: ScheduledRow, session: DaemonSession): Promise<'next' | 'hold'> {
    const { template } = this.options
    const active = this.active()
    const caps = effectiveCaps(template.caps, run.occurrence.capsException, row.capsException)
    const task = taskFrom(row), selected = agentFor(task, session.state.taskAgents)
    const pool = selected.pool ?? selected.kind ?? 'claude'
    // Admission refuses this row too. Asked first, it says why and never lets a row that cannot run hold the queue head.
    if (!finishesBy(task, instant(this.clock()), instant(run.occurrence.end))) {
      this.event(run, 'wait', 'past-the-deadline', row.id, run.occurrence.end); return 'next'
    }
    const where = await session.hosts?.where(task, session.state)
    if (where === 'wait') { this.event(run, 'wait', 'no agent host can take the row', row.id, run.occurrence.end); return 'next' }
    let here: DeviceReading | null = null
    const deviceAt = async () => {
      here = await this.measureDevice(row.cwd ?? this.options.config.folder)
      return where === 'remote' ? memoryElsewhere(here) : here
    }
    const reading = await deviceAt()
    const now = this.clock()
    const gate = deviceGate({ now, end: run.occurrence.end, row: row.id, gpu: row.gpu === true,
      running: active.length, runningGpu: active.some(row => row.gpu), reading, policy: template.gates, timers: run.timers })
    run.timers = gate.timers
    const v = gate.verdict
    if (v.kind === 'offload') { run.diskPath = row.cwd ?? this.options.config.folder; await this.diskStop(run); return 'hold' }
    if (v.kind === 'stop') { await this.gateStop(run, v.reason); return 'hold' }
    if (v.kind !== 'start') {
      this.event(run, v.kind, v.reason, row.id, v.until)
      return v.kind === 'skip' ? 'next' : 'hold'
    }
    const capacity = schedulerCapacity(caps, active, { pool, lock: row.lock, cwd: row.cwd, resource: row.resource })
    if (capacity !== null) { this.event(run, 'wait', capacity, row.id, run.occurrence.end); return 'next' }
    const waiting = this.preconditionWait(task, session, now)
    if (waiting !== null) { this.event(run, 'wait', waiting, row.id, run.occurrence.end); return 'next' }
    const decision = await session.admit({ phase: 'dispatching', events: [], commands: [{ kind: 'start-task', task: task.id, pool }] }, caps.pools)
    if (decision.commands.length === 0) {
      // A row held for an overlapping path, a missing folder or an effort Codex does not take says so; any other refusal is the pool's.
      const held = session.state.heldRows?.find(hold => hold.task === task.id && (hold.why.startsWith(PATH_HOLD_PREFIX) || isMissingFolderHold(hold.why) || isCodexEffortHold(hold.why)))
      this.event(run, 'wait', held?.why ?? 'pool-admission', row.id, run.occurrence.end); return 'next'
    }
    // Budget readers can take time: re-read devices and the clock at the launch boundary.
    const latest = await deviceAt()
    const finalGate = deviceGate({ now: this.clock(), end: run.occurrence.end, row: row.id, gpu: row.gpu === true,
      running: active.length, runningGpu: active.some(row => row.gpu), reading: latest, policy: template.gates, timers: run.timers })
    run.timers = finalGate.timers
    if (finalGate.verdict.kind !== 'start') {
      const final = finalGate.verdict
      if (final.kind === 'offload') { run.diskPath = row.cwd ?? this.options.config.folder; await this.diskStop(run) }
      else if (final.kind === 'stop') await this.gateStop(run, final.reason)
      else if (final.kind === 'wait' || final.kind === 'skip') this.event(run, final.kind, final.reason, row.id, final.until)
      return final.kind === 'skip' ? 'next' : 'hold'
    }
    // Placement reads the hosts again. If it would now start the row here, this machine's own memory has to pass first.
    const local = where !== 'remote' ? null : deviceGate({ now: this.clock(), end: run.occurrence.end, row: row.id, gpu: row.gpu === true,
      running: active.length, runningGpu: active.some(row => row.gpu), reading: here, policy: template.gates, timers: run.timers }).verdict
    session.hosts?.barLocal(String(task.id), local === null || local.kind === 'start' ? null : `this machine's weekly memory gate says ${local.reason}`)
    await this.save()
    // Dispatch may prepare a remote host, so ask first. It asks again (`mayStart`) just before the pane opens.
    const dispatched = await this.laneOpen() ? await session.dispatch(decision) : 'held'
    if (dispatched === 'deferred') {
      this.event(run, 'wait', 'daemon start capacity changed; retry next tick', row.id, run.occurrence.end)
      return 'hold'
    }
    if (!session.state.started.includes(task.id)) {
      if (this.hold !== null) return 'hold'
      const waiting = session.state.heldRows?.find(hold => hold.task === task.id && session.hosts?.holds(hold.why))
      if (waiting !== undefined) { this.event(run, 'wait', waiting.why, row.id, run.occurrence.end); return 'next' }
      // Another pane has the row's model server: the run stays up and tries again next tick.
      if (session.state.heldRows?.some(hold => hold.task === task.id && hold.why === MODEL_SERVER_HOLD)) {
        this.event(run, 'wait', MODEL_SERVER_HOLD, row.id, run.occurrence.end); return 'next'
      }
      await this.stop(run, 'dispatch-failed'); return 'hold'
    }
    this.event(run, 'started', 'healthy; capacity admitted', row.id)
    await this.rememberPanes(run, session)
    await this.save()
    return 'next'
  }

  private async end(run: ScheduledRun, reason: string): Promise<void> {
    if (run.ended) return
    run.ended = true
    this.event(run, 'ended', reason)
    const session = await this.session(run)
    if (session.state.stopped === null) await session.log.append({ kind: 'run.stopped', at: instant(this.clock()), origin: { kind: 'schedule' }, causedBy: null })
    for (const row of this.state.rows.filter(row => run.loaded.includes(row.id) && !this.started(row.id))) {
      const next = this.windows.find(window => window.start >= run.occurrence.end && window.workTypes.includes(row.workType) &&
        finishesBy(taskFrom(row), instant(window.start), instant(window.end)))
      this.event(run, 'rollover', row.gpu ? 'unstarted GPU row' : 'unstarted row', row.id, next?.start ?? null, next?.key ?? null)
    }
    await this.cleanup(run)
    await this.save()
  }

  private async stop(run: ScheduledRun, reason: string): Promise<void> {
    run.stopped ??= reason
    this.event(run, 'stopped', reason)
    await this.end(run, reason)
    await this.ping(run, `Run ${run.occurrence.title} stopped: ${reason}. Running work continues.`)
  }

  private async gateStop(run: ScheduledRun, reason: string): Promise<void> {
    if (reason === 'window-ended') await this.end(run, reason)
    else await this.stop(run, reason)
  }

  private async ping(run: ScheduledRun, body: string): Promise<void> {
    if (run.notified && run.alert === body) return
    if (run.alert !== body) {
      run.notified = false
      run.notifyAfter = 0
      run.alertId = undefined
    }
    run.alert = body
    if (this.clock() < run.notifyAfter) return
    run.alertId ??= randomUUID()
    run.notifyAfter = this.clock() + 60_000
    await this.save()
    try {
      await this.options.dependencies.notify(body, run.alertId)
      run.notified = true
      this.event(run, 'ping', body)
    } catch {
      this.event(run, 'wait', 'alert-delivery-failed; retry in one minute', null, run.notifyAfter)
    }
  }

  private async diskStop(run: ScheduledRun, window: string | null = null): Promise<void> {
    run.stopped = 'disk-low'
    await this.end(run, 'disk-low')
    if (!run.offloaded) {
      run.offloaded = true
      run.diskChecked = false
      this.event(run, 'offload', 'one bounded cold-file offload attempt', null, null, window === run.occurrence.key ? null : window)
      await this.save()
      try { await (this.options.dependencies.offload?.() ?? external(this.options.template.offload, this.options.config.folder, this.options.template.gates.offloadTimeoutMs)) }
      catch (error) { run.diskChecked = true; await this.ping(run, `Offload failed: ${String(error)}`); return }
    }
    const reading = await this.measureDevice(run.diskPath ?? this.options.config.folder)
    if (reading === null || reading.diskFreeGB < this.options.template.gates.diskFreeGB) await this.ping(run, 'Run stopped: disk space still low after offload.')
    run.diskChecked = true
  }

  private async cleanup(run: ScheduledRun): Promise<void> {
    const session = await this.session(run)
    for (const event of [...rowsIn(await session.log.events()).starts]) {
      if (run.cleaned.includes(event.pane) || session.state.running.some(active => active.pane === event.pane)) continue
      const cwd = this.state.rows.find(row => row.id === event.task)?.cwd ?? null
      const result = await (this.options.dependencies.cleanup?.(event.pane, cwd) ?? cleanupRunPane(this.options.config, event.pane, cwd))
      this.event(run, result.startsWith('closed:') ? 'cleanup' : 'kept-pane', result, event.task)
      const record = this.state.panes.find(record => record.pane === event.pane)
      if (record !== undefined) record.closed = result.startsWith('closed:')
      run.cleaned.push(event.pane)
    }
  }

  private async rememberPanes(run: ScheduledRun, session: DaemonSession): Promise<void> {
    for (const event of rowsIn(await session.log.events()).starts) {
      let pane = this.state.panes.find(pane => pane.pane === event.pane)
      if (pane === undefined) {
        pane = { pane: String(event.pane), row: String(event.task), run: run.occurrence.key,
          cwd: this.state.rows.find(row => row.id === event.task)?.cwd ?? null,
          since: Number(event.at), finished: false, closed: false }
        this.state.panes.push(pane)
      }
      pane.finished = !session.state.running.some(active => active.pane === event.pane)
    }
  }

  private async sweep(): Promise<void> {
    const candidates = []
    for (const pane of this.state.panes.filter(pane => pane.finished && !pane.closed)) {
      const mb = await idlePaneMB(this.options.config, pane.pane)
      if (mb !== null) candidates.push({ pane, mb })
    }
    let totalMB = candidates.reduce((sum, candidate) => sum + candidate.mb, 0)
    const { idlePaneMemoryCapGB, paneMaxAgeMs } = this.options.template.gates
    for (const { pane, mb } of candidates.sort((a, b) => a.pane.since - b.pane.since)) {
      if (totalMB <= idlePaneMemoryCapGB * 1000 && this.clock() - pane.since < paneMaxAgeMs) continue
      const run = this.state.runs.find(run => run.occurrence.key === pane.run)!
      const result = await cleanupRunPane(this.options.config, pane.pane, pane.cwd)
      pane.closed = result.startsWith('closed:')
      if (pane.closed) totalMB -= mb
      this.event(run, pane.closed ? 'cleanup' : 'kept-pane', `hourly backstop: ${result}`, pane.row)
    }
  }

  private async settle(run: ScheduledRun): Promise<void> {
    const session = await this.session(run)
    // Weekly admission owns starts, but draining windows share the daemon's deadline rule.
    if ((session.state.running.length > 0 || owesRecap(session.state)) && this.clock() >= run.occurrence.end) {
      if (await session.dispatch(await session.nextDecision()) === 'deferred') return
      await this.rememberPanes(run, session)
    }
    await this.cleanup(run)
    if (session.state.running.length !== 0 || owesRecap(session.state)) return
    await session.settleWorkspace()
    if (!(await session.log.events()).some(event => event.kind === 'run.ended')) await session.log.append({ kind: 'run.ended', outcome: run.stopped === null ? 'deadline-passed' : 'stopped', at: instant(this.clock()), origin: { kind: 'schedule' }, causedBy: null })
    run.closed = true
    await this.save()
    await session.close()
    this.sessions.delete(run.occurrence.key)
  }
}
