/** Mechanical prompt helpers have a fresh, bounded session on the assistant's own integration. */
import { HelperConfig } from './config.js'
import type { Effort } from './config.js'
import { DEFAULT_RUNNER_KIND, argsFor, gitEnvFor, loginFor, runnerEnvFor } from './task-agent.js'
import { AGENT_NAME_MAX, helperName } from './names.js'

/** CLI settings apply to this session only, leaving the standing desk unchanged.
 * https://code.claude.com/docs/en/model-config#extended-context
 * A bare Sonnet 5 model has a native 1M window; omitting [1m] is not a cap.
 */
export function helperArgsFor(
  config: HelperConfig = HelperConfig.parse({}),
): readonly string[] {
  const model = config.model.replace(/\[1m\]$/i, '')
  return [
    '--model',
    config.contextWindow === '1m' ? `${model}[1m]` : model,
    '--autocompact',
    config.contextWindow,
    '--settings',
    JSON.stringify({
      env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: config.contextWindow === '200k' ? '1' : '0' },
      permissions: { denyInsteadOfPrompting: true },
    }),
    '--append-system-prompt',
    'You are a short-lived helper answering only the supplied supervisor prompt. Read its snapshot, event tail and named skill; write any required answer through the control-file contract. Do not take over the standing desk or invent new work. If recovery needs missing context, code changes or human input, report stuck with the evidence. Stop after answering.',
  ]
}

/** Everything a helper's pane is started with. */
export type HelperStart = {
  readonly kind: string
  readonly args: readonly string[]
  readonly envFile?: string
  readonly settings?: string
  readonly env?: Readonly<Record<string, string>>
}

/**
 * **What a helper starts on: the assistant's own integration unless
 * `helper.runner` names another.** The kind is `runner.kind`, then
 * `agent.kind`, then `claude`; the login is `runner.env`, then `agent.env`
 * when the helper runs the assistant's own kind (`loginFor`).
 *
 * A Claude helper keeps `helperArgsFor`'s arguments — the model, the window
 * and the system prompt that keeps it short-lived. Any other kind takes the
 * arguments a task on that kind would (`argsFor`), and no system prompt: none
 * of the other runners takes one as a flag, and the prompt it is sent already
 * says what it is for. Before this every helper was `kind: 'claude'`, so a
 * Cursor assistant's helper opened the Claude CLI on whatever login its herdr
 * server held (29 September).
 *
 * `gitPaths` are the git paths of the directory the helper starts in — the
 * agent repo — that a sandboxed runner is granted (`gitPathsFor` in
 * `packages/runtime`). A Codex helper has the same read-only `.git`
 * a Codex task row has, so without them it cannot commit the file it was
 * opened to write. With them it also gets the git settings that keep it off
 * `.git/config` (`gitEnvFor`).
 */
export function helperStartFor(
  assistant: {
    readonly kind?: string | undefined
    readonly env?: Readonly<Record<string, string>> | undefined
  },
  helper: HelperConfig = HelperConfig.parse({}),
  agentRepo?: string,
  gitPaths: readonly string[] = [],
): HelperStart {
  const runner = helper.runner ?? {}
  const kind = runner.kind ?? assistant.kind ?? DEFAULT_RUNNER_KIND
  const args =
    kind === 'claude'
      ? helperArgsFor(runner.model === undefined ? helper : { ...helper, model: runner.model })
      : argsFor(
          kind,
          runner.model === undefined ? {} : { model: runner.model },
          agentRepo,
          undefined,
          gitPaths,
        )
  const login = loginFor(runner.env, kind, assistant) ?? {}
  const env = {
    ...login,
    ...(runnerEnvFor(kind, runner.model === undefined ? {} : { model: runner.model }) ?? {}),
    ...(gitEnvFor(kind, gitPaths, login) ?? {}),
  }
  return {
    kind,
    args,
    ...(runner.envFile === undefined ? {} : { envFile: runner.envFile }),
    ...(runner.settings === undefined ? {} : { settings: runner.settings }),
    ...(Object.keys(env).length === 0 ? {} : { env }),
  }
}

/**
 * **What the standing session starts on when a run finds it gone.**
 *
 * The kind is `agent.kind`, then `claude`; the login is `agent.env`; the
 * arguments are the ones a task on that kind takes for `agent.model` and
 * `agent.effort` (`argsFor`). No helper system prompt and no window cap: this
 * is the long-lived session the desk prompts go to, not a short-lived helper.
 *
 * Until this existed nothing started that session. A person started it by
 * hand, and when it exited between two runs the next run raised
 * `no agent answers to <name>` on every desk prompt until morning — 64
 * undelivered on the midnight run of 7 October.
 *
 * `gitPaths` are the agent repo's git paths, granted to a Codex or Copilot
 * session with the git settings that keep it off `.git/config`.
 */
export function standingStartFor(
  assistant: {
    readonly kind?: string | undefined
    readonly env?: Readonly<Record<string, string>> | undefined
    readonly model?: string | undefined
    readonly effort?: Effort | undefined
  },
  agentRepo?: string,
  gitPaths: readonly string[] = [],
): HelperStart {
  const kind = assistant.kind ?? DEFAULT_RUNNER_KIND
  const chosen = {
    ...(assistant.model === undefined ? {} : { model: assistant.model }),
    ...(assistant.effort === undefined ? {} : { effort: assistant.effort }),
  }
  const env = {
    ...(assistant.env ?? {}),
    ...(runnerEnvFor(kind, chosen) ?? {}),
    ...(gitEnvFor(kind, gitPaths, assistant.env) ?? {}),
  }
  return {
    kind,
    args: argsFor(kind, chosen, agentRepo, undefined, gitPaths),
    ...(Object.keys(env).length === 0 ? {} : { env }),
  }
}

/**
 * herdr's rule, and the reason a slug has to be trimmed rather than appended.
 * It lives in `names.js` now, beside the other name derivations, because the workspace
 * reader needs the same rule and importing *the helper module* to check a queue
 * row would have been the wrong direction. Re-exported so nothing that already
 * reads it from here has to move.
 */
export { AGENT_NAME_MAX }

/**
 * Lower-case, and only the characters herdr takes. A prompt kind and a task id
 * are both already in that alphabet; this exists so a slug from anywhere else
 * cannot produce a name the adapter will refuse.
 */
export { helperName }

/**
 * What a helper is opened *about*, which is what makes it appropriate to the
 * task rather than a blanket second assistant.
 *
 * The outstanding task when there is one, because that is the thing a person
 * would name the pane after. The prompt otherwise, because an escalation with
 * no outstanding work is still about something.
 */
export const helperSlugFor = (prompt: string, task: string | null): string => task ?? prompt
