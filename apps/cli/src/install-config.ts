import { resolve, join } from 'node:path'
import { readMetadata, replaceFile } from '@positronic/runtime'
import type { InstanceScope } from '@positronic/runtime'
import type { PositronicConfig } from '@positronic/records'
import { validateConfig } from './config-validation.js'
import { INSTANCE_NAME_MAX, isInstanceName } from '../../../packages/deciding/src/names.js'
import type { PoolsConfig, ReviewTiersConfig, TaskAgentsConfig } from '../../../packages/deciding/src/index.js'
import { WINDOW_CEILING_PCT } from '../../../packages/deciding/src/headroom.js'
import { whyModelCannotRun } from '../../../packages/deciding/src/task-agent.js'
import type { RecallMemexConfig } from '../../../packages/deciding/src/config.js'
import { invokedCommand } from './command.js'

export const HARNESSES = ['claude', 'cursor', 'copilot', 'codex', 'pi', 'opencode', 'agy'] as const
export type Harness = PositronicConfig['chat']['harness']
export type Lane = PositronicConfig['lanes'][number]
/** One account on one provider; `account` names it and `configRoots` holds one root per harness that can spend it. */
export type IntegrationLane = {
  name: string; harness: Harness; modelFamilies: string[]
  account?: string; configRoots?: Partial<Record<Harness, string>>
  budget?: {
    billingKind: 'subscription' | 'prepaid' | 'credits' | 'metered' | 'local'
    amount: number
    unit: string
    period: { startsAt: number; endsAt: number }
    resetRule: { previousResetAt: number; nextResetAt: number }
    /** How long a reading stands before the forecast says maybe. */
    maxReadingAgeMs: number
    readings: readonly { at: number; amount: number; unit: string; source: 'measured' | 'estimated' }[]
  }
}
export type InstallConfig = Omit<PositronicConfig, 'pools' | 'taskAgents' | 'reviewTiers' | 'recall' | 'run'> & {
  /** Older in-memory callers may omit this; the persisted schema always supplies its defaults. */
  run?: PositronicConfig['run']
  pools?: PoolsConfig
  taskAgents?: TaskAgentsConfig
  reviewTiers?: ReviewTiersConfig
  recall: boolean | { memex: RecallInstallMemexConfig }
  scope: InstanceScope
}
export const runSettings = (config: Pick<InstallConfig, 'run'>): PositronicConfig['run'] =>
  config.run ?? { model: 'claude-opus-5-6', effort: 'high' }

/**
 * **The run settings the chat pane can start on.** `run` is shared with the
 * run pane, which is always Claude, so its model is a Claude model unless the
 * person changed it. Handed to a Codex chat that became `-m claude-opus-5-6`,
 * a model Codex refuses. Where the chat's harness cannot serve the run model
 * (`whyModelCannotRun`), the chat starts on its harness's own default model
 * at the run effort. An agy chat keeps the run model: agy's models are its
 * pool's allow-list, which a chat pane has none of.
 */
export const chatSettings = (config: Pick<InstallConfig, 'run' | 'chat'>): { readonly model?: string; readonly effort: PositronicConfig['run']['effort'] } => {
  const run = runSettings(config)
  if (config.chat.harness === 'agy') return run
  return whyModelCannotRun({ kind: config.chat.harness, model: run.model }) === null ? run : { effort: run.effort }
}
export type RecallInstallMemexConfig = RecallMemexConfig
export type Ask = (question: string) => Promise<string>

const harnessHomePaths: Record<Harness, string> = {
  claude: '.claude', cursor: '.cursor', copilot: '.copilot', codex: '.codex',
  pi: '.pi/agent', opencode: '.config/opencode',
  agy: '.gemini/antigravity-cli',
}

/** The root override for an explicitly selected integration; ordinary panes use the harness's own home. */
export function launchRoot(config: InstallConfig, harness: Harness, integration?: string): string | undefined {
  if (integration === undefined) return undefined
  const root = config.integrations?.find(lane => lane.name === integration)?.configRoots?.[harness]
  if (root === undefined) throw new Error(`Integration ${integration} declares no ${harness} config root; fix: edit positronic.config.json`)
  return root
}

/** Resolve the config directory a harness reads, including its normal home when no integration overrides it. */
export function harnessRoot(config: Pick<InstallConfig, 'integrations'> | undefined, harness: Harness, home: string, integration?: string): string {
  const root = integration === undefined ? undefined : config?.integrations?.find(lane => lane.name === integration)?.configRoots?.[harness]
  if (integration !== undefined && root === undefined) throw new Error(`Integration ${integration} declares no ${harness} config root; fix: edit positronic.config.json`)
  return root ?? join(home, harnessHomePaths[harness])
}

export function harness(value: string): Harness {
  if (!(HARNESSES as readonly string[]).includes(value)) throw new Error(`Unknown harness ${value}; choose ${HARNESSES.join(', ')}`)
  return value as Harness
}

export async function questions(ask: Ask, home: string): Promise<InstallConfig> {
  const name = (await ask('Name: ')).trim()
  if (!isInstanceName(name)) throw new Error(`Name must be a lowercase plain name, at most ${INSTANCE_NAME_MAX} characters`)
  const answer = (await ask('Folder: ')).trim()
  if (!answer) throw new Error('Folder is required; fix: choose an empty absolute folder')
  const folder = resolve(answer)
  const chat = harness((await ask(`Chat harness (${HARNESSES.join(', ')}): `)).trim())
  const tasks = (await ask('Task harnesses (default chat harness): ')).trim()
  const lanes = (await ask('Lanes (none, or name@HH:MM-HH:MM; default none): ')).trim()
  return validateConfig({
    name, folder, session: name, chat: { harness: chat }, tasks: { harnesses: tasks ? tasks.split(',').map(v => harness(v.trim())) : [chat] },
    lanes: parseLanes(lanes), recall: false, seeds: { rate: 1, ceiling: WINDOW_CEILING_PCT },
    roots: Object.fromEntries(HARNESSES.map(h => [h, harnessRoot(undefined, h, home)])) as Record<Harness, string>,
    scope: { repos: [folder], recall: join(folder, 'recall'), vault: join(folder, 'vault') },
  })
}

function parseLanes(value: string): Lane[] {
  if (!value || value === 'none') return []
  return value.split(',').map(part => {
    const match = /^([a-z][a-z0-9_-]*)@([0-2]\d:[0-5]\d)-([0-2]\d:[0-5]\d)$/.exec(part.trim())
    if (!match || Number(match[2]?.slice(0, 2)) > 23 || Number(match[3]?.slice(0, 2)) > 23) throw new Error('Lane format is name@HH:MM-HH:MM')
    return { name: match[1]!, at: match[2]!, until: match[3]!, on: true }
  })
}

export const writeConfig = (config: InstallConfig): Promise<void> => replaceFile(join(config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
/** A relative --folder names a folder under the caller's directory; a blank one names nothing. */
export function instanceFolder(folder: string): string {
  if (folder.trim() === '') throw new Error('Folder is blank; fix: pass --folder <instance folder>, or . for the current directory')
  return resolve(folder)
}

export async function readConfig(given: string): Promise<InstallConfig> {
  const folder = instanceFolder(given)
  const text = await readMetadata([folder], join(folder, 'positronic.config.json'))
  if (text === null) throw new Error(`Missing positronic.config.json; fix: run ${invokedCommand('init')}`)
  const config = validateConfig(JSON.parse(text))
  // Loading one folder cannot redirect an operation to another instance.
  if (resolve(config.folder) !== resolve(folder)) {
    const { realpath } = await import('node:fs/promises')
    if (await realpath(config.folder) !== await realpath(folder)) throw new Error('Config folder mismatch; fix: load the declared instance folder')
  }
  return config
}
