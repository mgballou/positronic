#!/usr/bin/env node
// A stand-in for systemctl, launchctl, loginctl and herdr that keeps each job's state in a file.
// It answers the way the real tools do for the calls Positronic makes, and after every call it
// counts the dispatchers of each lane, so a test can prove that no step ever ran two at once.
//
// Usage: service-manager-model.mjs <tool> <args...>
//        service-manager-model.mjs owners   prints each lane's dispatchers as JSON, records nothing
// POSITRONIC_MODEL_STATE  JSON state file (required; a test seeds it)
// POSITRONIC_MODEL_UNITS  the scheduler directory the job files live in (required)
// POSITRONIC_MODEL_FAIL_START  comma-separated job-name prefixes whose start fails
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import process from 'node:process'

const [tool, ...args] = process.argv.slice(2)
const statePath = process.env.POSITRONIC_MODEL_STATE
const units = process.env.POSITRONIC_MODEL_UNITS
if (!statePath || !units) throw new Error('The service manager model needs POSITRONIC_MODEL_STATE and POSITRONIC_MODEL_UNITS')
const state = JSON.parse(readFileSync(statePath, 'utf8'))
state.jobs ??= {}
state.calls ??= []
state.overlaps ??= []
const failStart = (process.env.POSITRONIC_MODEL_FAIL_START ?? '').split(',').filter(Boolean)

const job = name => (state.jobs[name] ??= { enabled: false, active: false })
const known = name => existsSync(join(units, name)) || state.jobs[name] !== undefined
const injected = name => failStart.some(prefix => name.startsWith(prefix))

/** The lane a dispatcher serves, or undefined for anything that does not trigger a lane. */
function laneOf(name) {
  const match = /^dev\.(assistant-core|positronic)\.[^.]+\.([^.]+)(\.timer)?$/.exec(name)
  return match ? match[2] : undefined
}

/** Actual owners are active; overlap checks also include enabled timers that could start later. */
function dispatchers(jobs, includeEnabled = false) {
  const lanes = {}
  for (const [name, value] of Object.entries(jobs)) {
    const lane = laneOf(name)
    if (lane === undefined || !(value.active || (includeEnabled && value.enabled))) continue
    ;(lanes[lane] ??= []).push(name)
  }
  for (const list of Object.values(lanes)) list.sort()
  return lanes
}

function finish(code, stdout = '', stderr = '') {
  state.calls.push(`${tool} ${args.join(' ')}${code ? ` -> ${code}` : ''}`)
  for (const [lane, names] of Object.entries(dispatchers(state.jobs, true))) {
    if (names.length > 1) state.overlaps.push(`lane ${lane}: ${names.join(' + ')} after "${tool} ${args.join(' ')}"`)
  }
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
  const fenced = args.includes('disable') || args.includes('bootout')
  const fence = code === 0 && fenced && args.some(value => /dev\.assistant-core\.codex\.night(\.timer)?$/.test(value))
  const fault = process.env.POSITRONIC_MODEL_FENCE_FAULT
  if (fence) {
    const folder = process.env.POSITRONIC_MODEL_INSTANCE
    if (fault === 'interrupt') process.kill(process.ppid, 'SIGKILL')
    if (fault === 'config') chmodSync(folder, 0o555)
    if (fault === 'capabilities') mkdirSync(join(folder, 'CAPABILITIES.md'))
  }
  if (code === 0 && args.some(value => /dev\.positronic\.nova\.night(\.(timer|plist))?$/.test(value))) {
    const started = args.includes('enable') || args.includes('bootstrap')
    if ((fault === 'after-start' && started) || (fault === 'rollback' && fenced)) process.kill(process.ppid, 'SIGKILL')
  }
  if (stdout) process.stdout.write(stdout)
  if (stderr) process.stderr.write(stderr)
  process.exit(code)
}

function systemctl() {
  const rest = args[0] === '--user' ? args.slice(1) : args
  const [verb, ...more] = rest
  const name = more.filter(value => !value.startsWith('--'))[0]
  if (verb === 'daemon-reload') return finish(0)
  if (verb === 'is-active') return job(name).active ? finish(0, 'active\n') : finish(3, 'inactive\n')
  if (verb === 'is-enabled') {
    if (job(name).enabled) return finish(0, 'enabled\n')
    return existsSync(join(units, name)) ? finish(1, 'disabled\n') : finish(1, '', `Failed to get unit file state for ${name}: No such file or directory\n`)
  }
  if (verb === 'enable' && more.includes('--now')) {
    if (!existsSync(join(units, name))) return finish(1, '', `Failed to enable unit: Unit file ${name} does not exist.\n`)
    job(name).enabled = true
    if (injected(name)) return finish(1, '', `Failed to start ${name}: injected failure\n`)
    Object.assign(job(name), { enabled: true, active: true })
    return finish(0)
  }
  if (verb === 'disable' && more.includes('--now')) {
    if (!known(name)) return finish(1, '', `Failed to disable unit: Unit file ${name} does not exist.\n`)
    Object.assign(job(name), { enabled: false, active: false })
    return finish(0)
  }
  if (verb === 'stop') {
    if (!known(name)) return finish(5, '', `Failed to stop ${name}: Unit ${name} not loaded.\n`)
    job(name).active = false
    return finish(0)
  }
  return finish(1, '', `service manager model: unsupported systemctl ${rest.join(' ')}\n`)
}

function launchctl() {
  const [verb, target, path] = args
  const label = verb === 'bootstrap' ? basename(path ?? '').replace(/\.plist$/, '') : (target ?? '').split('/').pop()
  if (verb === 'print') return job(label).active ? finish(0, `${target} = {\n\tstate = waiting\n}\n`) : finish(113, '', `Could not find service "${label}" in domain for port\n`)
  if (verb === 'bootout') {
    if (!job(label).active) return finish(3, '', 'Boot-out failed: 3: No such process\n')
    Object.assign(job(label), { enabled: false, active: false })
    return finish(0)
  }
  if (verb === 'bootstrap') {
    if (!path || !existsSync(path)) return finish(5, '', 'Bootstrap failed: 5: Input/output error\n')
    if (job(label).active) return finish(5, '', 'Bootstrap failed: 5: Input/output error\n')
    if (injected(label)) return finish(5, '', 'Bootstrap failed: 5: Input/output error (injected failure)\n')
    Object.assign(job(label), { enabled: true, active: true })
    return finish(0)
  }
  return finish(1, '', `service manager model: unsupported launchctl ${args.join(' ')}\n`)
}

if (tool === 'owners') process.stdout.write(`${JSON.stringify(dispatchers(state.jobs))}\n`)
else if (tool === 'systemctl') systemctl()
else if (tool === 'launchctl') launchctl()
else if (tool === 'loginctl') finish(args[0] === 'enable-linger' ? 0 : 1)
else if (tool === 'herdr' && args.includes('agent') && args.includes('get')) finish(0, '{"result":{"agent":{"interactive_ready":true,"agent_status":"idle"}}}\n')
else finish(1, '', `service manager model: unsupported ${tool} ${args.join(' ')}\n`)
