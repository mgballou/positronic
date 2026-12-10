import { accessSync, constants, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { homedir } from 'node:os'

import { deliverToFor, helperName, helperSlugFor, helperStartFor } from '../../../packages/deciding/src/index.js'
import { HelperConfig } from '../../../packages/deciding/src/config.js'
import type { PromptKind } from '../../../packages/deciding/src/prompt.js'
import { agentName } from '../../../packages/deciding/src/primitives.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { herdrSession, runHerdr } from '../../../packages/runtime/src/herdr-session.js'
import type { HerdrRun } from '../../../packages/runtime/src/herdr-session.js'
import { rootVariables } from '../../cli/src/chat.js'
import { scopeEnvironment } from '../../cli/src/instance-scope.js'
import { launchRoot } from '../../cli/src/install-config.js'
import type { InstallConfig } from '../../cli/src/install-config.js'
import { trustClaudeFolder } from '../../cli/src/trust.js'

type JsonObject = Readonly<Record<string, unknown>>
const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)
const parseJson = (text: string): JsonObject => {
  const value: unknown = JSON.parse(text)
  if (!isObject(value)) throw new Error('Herdr returned a non-object response')
  return value
}
const getPath = (value: JsonObject, path: readonly string[]): unknown => path.reduce<unknown>(
  (current, key) => isObject(current) ? current[key] : undefined,
  value,
)

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

/** A helper launch or prompt failed; `helper` names the pane the prompt was meant for. */
export class HelperStartError extends Error {
  constructor(readonly helper: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'HelperStartError'
  }
}

/** Deliver a prompt to the standing agent, or open its helper when the routed pane is busy. */
export async function sendRoutedPrompt(input: {
  readonly config: InstallConfig
  readonly run: HerdrRun
  readonly prompt: PromptKind
  readonly body: string
  readonly task: string | null
  readonly sendToAssistant?: (name: string, body: string) => Promise<void>
  readonly home?: string
  /** Send to a helper whatever the run pane is doing: an idle-pool ask, or any desk prompt past the chat's share. */
  readonly toHelper?: boolean
}): Promise<string> {
  const session = herdrSession(input.config)
  // The daemon's prompts land in the run pane, not the person's chat.
  const runPane = namesFor(input.config.name).runPane
  if (input.toHelper === true ||
    (deliverToFor(input.prompt, undefined) === 'helper' && agentIsWorking(input.run, session, runPane))) {
    return startHelper(input.config, input.run, input.prompt, input.body, input.task, input.home ?? homedir())
  }
  if (input.sendToAssistant === undefined) runHerdr(input.run, session, 'agent', 'prompt', runPane, input.body)
  else await input.sendToAssistant(runPane, input.body)
  return agentName(runPane)
}

function agentIsWorking(run: HerdrRun, session: ReturnType<typeof herdrSession>, name: string): boolean {
  try {
    const response = parseJson(runHerdr(run, session, 'agent', 'get', name))
    return getPath(response, ['result', 'agent', 'agent_status']) === 'working'
  } catch {
    return false
  }
}

async function startHelper(
  config: InstallConfig,
  run: HerdrRun,
  prompt: PromptKind,
  body: string,
  task: string | null,
  home: string,
): Promise<string> {
  const session = herdrSession(config)
  const name = helperName(agentName(config.name), helperSlugFor(prompt, task), prompt)
  try {
    await launchHelper(config, run, session, name, body, home)
  } catch (error) {
    throw new HelperStartError(name, error)
  }
  return name
}

async function launchHelper(
  config: InstallConfig,
  run: HerdrRun,
  session: ReturnType<typeof herdrSession>,
  name: string,
  body: string,
  home: string,
): Promise<void> {
  const listed = parseJson(runHerdr(run, session, 'agent', 'list'))
  const agents = getPath(listed, ['result', 'agents'])
  if (!Array.isArray(agents)) throw new Error('Herdr agent list did not contain agents')
  if (!agents.some((agent) => isObject(agent) && agent['name'] === name)) {
    const start = helperStartFor({ kind: config.chat.harness }, HelperConfig.parse({}))
    const configRoot = launchRoot(config, config.chat.harness, config.chat.integration)
    const rootVariable = rootVariables[config.chat.harness]
    if (configRoot !== undefined && rootVariable === undefined) throw new Error(`${config.chat.harness} has no supported config-root override`)
    const workspaceEnv = {
      ...scopeEnvironment(config),
      ...start.env,
      ...(configRoot === undefined || rootVariable === undefined ? {} : { [rootVariable]: configRoot }),
      ...(config.runtime === undefined ? {} : { PATH: `${dirname(config.runtime)}:${process.env['PATH'] ?? ''}` }),
    }
    if (start.kind === 'claude') await trustClaudeFolder(config.folder, home, workspaceEnv)
    const environment = Object.entries(workspaceEnv).flatMap(([key, value]) => ['--env', `${key}=${value}`])
    const created = parseJson(runHerdr(run, session,
      'workspace', 'create', '--cwd', config.folder, '--label', name, '--no-focus', ...environment))
    const workspace = getPath(created, ['result', 'workspace', 'workspace_id']) ?? getPath(created, ['result', 'workspace_id'])
    const pane = getPath(created, ['result', 'root_pane', 'pane_id'])
    try {
      if (typeof pane !== 'string' || pane.length === 0) throw new Error('Herdr did not return a root pane for the helper workspace')
      sourceHelperFiles(run, session, name, pane, [start.envFile, start.settings].filter((file): file is string => file !== undefined))
      runHerdr(run, session, 'agent', 'start', name, '--kind', start.kind, '--pane', pane,
        '--timeout', '30000', ...(start.args.length === 0 ? [] : ['--', ...start.args]))
    } catch (error) {
      if (typeof workspace === 'string') {
        try { runHerdr(run, session, 'workspace', 'close', workspace) } catch { /* keep the launch error */ }
      }
      throw error
    }
  }
  runHerdr(run, session, 'agent', 'prompt', name, body)
}

function sourceHelperFiles(
  run: HerdrRun,
  session: ReturnType<typeof herdrSession>,
  name: string,
  pane: string,
  files: readonly string[],
): void {
  files.forEach((file, index) => {
    const path = resolve(file)
    try {
      if (!statSync(path).isFile()) throw new Error('not a regular file')
      accessSync(path, constants.R_OK)
    } catch (error) {
      const reason = error instanceof Error && 'code' in error ? String(error.code) : 'not a regular file'
      throw new Error(`Cannot start ${name}: helper source file ${path} is missing or unreadable (${reason})`)
    }
    const done = `positronic-helper-sourced-${String(index)}-ok`
    runHerdr(run, session, 'pane', 'run', pane,
      `set -a; . ${shellQuote(path)} && set +a && printf 'positronic-helper-sourced-%s-%s\\n' ${String(index)} ok`)
    runHerdr(run, session, 'pane', 'wait-output', pane, '--match', done, '--source', 'recent', '--timeout', '30000')
  })
}
