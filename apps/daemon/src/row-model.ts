import type { ChosenAgent, Decided, RunState, Task } from '../../../packages/deciding/src/index.js'
import { blockedModelNamedBy, whyModelBlocked, whyWorkKindForbids } from '../../../packages/deciding/src/index.js'
import { whyLinkCannotRun } from '../../../packages/deciding/src/task-agent.js'
import { runSettings } from '../../cli/src/install-config.js'
import type { InstallConfig } from '../../cli/src/install-config.js'
import type { CodexModelsReader } from './codex-models.js'

type Start = Extract<Decided['commands'][number], { readonly kind: 'start-task' }>

const MODEL_REQUIRED = 'model-required: set agent.model or choose a workKind that resolves to a model'

/** Inspect the model the launcher will pass, including named defaults available to this instance. */
export async function resolveRowModel(
  task: Task,
  state: RunState,
  command: Start,
  selected: ChosenAgent | undefined,
  config: Pick<InstallConfig, 'run'>,
  readCodexModels: CodexModelsReader | undefined,
): Promise<{ readonly model: string } | { readonly why: string }> {
  const blocked = blockedModelNamedBy(task, state.taskAgents)
  if (blocked !== null) return { why: blocked }
  if (selected === undefined) return { why: 'no-runner-serves-its-model: check the row model and runner' }

  const runner = selected.kind ?? state.taskKind ?? 'claude'
  const named = (command.routing?.model ?? selected.model)?.trim()
  const model = named || await fallbackModel(runner, config, readCodexModels)
  if (!model) return { why: MODEL_REQUIRED }
  const chosen = { ...selected, ...command.routing, model }
  const why = whyModelBlocked(model, state.taskAgents?.blocked) ??
    whyWorkKindForbids(task, chosen) ??
    whyLinkCannotRun(chosen, runner, state.pools)
  if (why === null) return { model }
  return { why: named ? why : `${why}; fix: set agent.model or choose a workKind that resolves to a model` }
}

async function fallbackModel(
  runner: string,
  config: Pick<InstallConfig, 'run'>,
  readCodexModels: CodexModelsReader | undefined,
): Promise<string | undefined> {
  if (runner === 'claude') return runSettings(config).model.trim()
  if (runner === 'codex') return (await readCodexModels?.())?.defaultModel?.trim()
  return undefined
}
