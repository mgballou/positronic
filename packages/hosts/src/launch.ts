import type { HarnessLaunch } from '@positronic/deciding'

import { codexGrants, portableArgs, prepareCheckout, trustFolder } from './checkout.js'
import type { Prepared } from './checkout.js'
import type { HostConfig } from './config.js'
import { checkedFolders } from './folders.js'
import { controlFor, remotePaneId, save } from './context.js'
import type { FleetContext } from './context.js'
import { agentWhy, inspectCheckout, portablePrompt } from './eligibility.js'
import { probeMultiplexer, startInHerdr, startInTmux } from './panes.js'
import type { Placed } from './store.js'
import { HostUnreachable, quote } from './transport.js'

const kindOf = (request: HarnessLaunch): 'claude' | 'codex' => {
  if (request.harness === 'claude-code') return 'claude'
  if (request.harness === 'codex') return 'codex'
  throw new Error(`a second host runs claude and codex agents, not ${request.harness}`)
}

/** The request's env, with the host's own config folders in place of anything from this machine. */
function envFor(request: HarnessLaunch, prepared: Prepared): Record<string, string> {
  const rest = Object.fromEntries(Object.entries(request.env).filter(([key]) => key !== 'CLAUDE_CONFIG_DIR' && key !== 'CODEX_HOME'))
  return { ...rest, CLAUDE_CONFIG_DIR: prepared.claudeConfigDir, CODEX_HOME: prepared.codexHome }
}

const preparedOf = (host: HostConfig, record: Placed): Prepared | null =>
  record.remoteCwd === null || record.sentinel === null ? null
    : { cwd: record.remoteCwd, sentinel: record.sentinel, claudeConfigDir: host.claudeConfigDir!, codexHome: host.codexHome! }

/** Make the checkout on the host and note it, before any agent exists there. */
async function prepare(
  context: FleetContext, host: HostConfig, record: Placed, request: HarnessLaunch,
): Promise<{ prepared: Prepared; record: Placed }> {
  const local = inspectCheckout(request.cwd, context.git)
  if ('why' in local) throw new Error(`cannot start ${record.task} on ${host.name}: ${local.why}`)
  const prepared = prepareCheckout(context.shell, host, context.instance, record.task, local)
  const suffix = `/${local.prefix.replace(/\/$/, '')}`
  const remoteTop = local.prefix !== '' && prepared.cwd.endsWith(suffix) ? prepared.cwd.slice(0, -suffix.length) : prepared.cwd
  trustFolder(context.shell, host, kindOf(request), prepared)
  const next = await save(context, record, {
    localTop: local.top, branch: local.branch, remoteCwd: prepared.cwd, remoteTop, sentinel: prepared.sentinel,
  })
  return { prepared, record: next }
}

async function startOn(context: FleetContext, host: HostConfig, placed: Placed, request: HarnessLaunch): Promise<{ runner: string }> {
  const kind = kindOf(request)
  const why = agentWhy({
    kind, env: envFor(request, { cwd: '', sentinel: '', claudeConfigDir: '', codexHome: '' }),
    sourceFiles: (request.sourceFiles ?? []).length > 0, poolSettings: request.poolAgent?.settings !== undefined,
  })
  if (why !== null) throw new Error(`cannot start ${placed.task} on ${host.name}: ${why}`)
  const args = portableArgs(request.args)
  const mux = placed.mux ?? probeMultiplexer(context.shell, host, context.session)
  let record = await save(context, placed, { mux, startedAt: context.now() })
  // An agent already there under this name keeps its checkout and sentinel as they are.
  const known = preparedOf(host, record)
  const running = known !== null && controlFor(context, host, mux).hasAgent(record.task)
  let prepared = known
  if (!running) ({ prepared, record } = await prepare(context, host, record, request))
  const start = {
    name: record.task, cwd: prepared!.cwd, kind, env: envFor(request, prepared!),
    args: kind === 'codex' ? [...args, ...codexGrants(context.shell, host, prepared!)] : args,
  }
  const pane = mux === 'tmux'
    ? startInTmux(context.shell, host, context.session, start)
    : startInHerdr(context.shell, host, context.session, start)
  // The agent only starts consuming memory after checkout and pane creation.
  await save(context, record, { pane, startedAt: context.now() })
  return { runner: remotePaneId(host.name, mux, pane) }
}

/**
 * Start the agent on the host its row was placed on. After a lost connection the
 * record stays with the host, so a retry looks there; any other failure frees it.
 */
export async function launchRemote(
  context: FleetContext, host: HostConfig, record: Placed, request: HarnessLaunch,
): Promise<{ runner: string }> {
  try {
    return await startOn(context, { ...host, ...checkedFolders(context.shell, host) }, record, request)
  } catch (error) {
    if (!(error instanceof HostUnreachable)) await save(context, await context.store.read(record.task) ?? record, { ended: true })
    throw error
  }
}

/** Git allows shell characters in a branch name, and the agent pastes this one into a command. */
const asWord = (value: string): string => /^[A-Za-z0-9._/-]+$/.test(value) ? value : quote(value)

/** The first prompt as the remote agent reads it: paths of its own checkout, and where to report. */
export function remoteBrief(prompt: string, record: Placed): string {
  const body = portablePrompt(prompt, record.localTop, record.remoteTop ?? record.localTop)
  const example = JSON.stringify({
    task: record.task, finished_at: '2026-01-01T00:00:00Z', elapsed_minutes: null, status: 'done', outcome: 'what you did',
    next: null, produced: [], checks: [{ kind: 'self-check', name: 'the goal check', result: 'passed', evidence: 'the command and its output' }],
  })
  return `${body}\n\n---\nThis task runs on another host, in ${record.remoteCwd ?? ''}. These lines override any other instruction above about where to report.\n` +
    `Your work reaches the person only through git: commit it and run \`git push origin ${asWord(record.branch ?? '')}\`.\n` +
    `Then write the sentinel, the only evidence you finished, to ${record.sentinel ?? ''}, once and last, shaped like:\n${example}\n` +
    'Name any produced file by its path inside this checkout.'
}
