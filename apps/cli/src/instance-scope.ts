import { dirname, join } from 'node:path'
import type { ReadScope } from '@positronic/runtime'
import { scopeRoots } from '@positronic/runtime'
import type { InstallConfig } from './install-config.js'
import type { Env } from './control.js'
import type { Command } from './command.js'
import { recallSearch } from './recall.js'

export function scopeEnvironment(config: InstallConfig): Record<string, string> {
  for (const key of ['repos', 'recall', 'vault'] as const) scopeRoots(config.scope, key)
  // POSITRONIC_INSTANCE lets a pane's `positronic answer` and `positronic stop` name this instance (road map N13).
  return { POSITRONIC_INSTANCE: config.name, POSITRONIC_SCOPE: JSON.stringify(config.scope), POSITRONIC_RECALL_ROOT: config.scope.recall, POSITRONIC_VAULT_ROOT: config.scope.vault,
    ...(config.runtime ? { POSITRONIC_RUNTIME: join(dirname(config.runtime), '../engine/runtime.mjs') } : {}) }
}

export function metadataScope(config: InstallConfig, additional: string[] = []): ReadScope {
  for (const key of ['repos', 'recall', 'vault'] as const) scopeRoots(config.scope, key)
  return { ...config.scope, metadata: [config.folder, ...Object.values(config.roots), ...additional] }
}

export function recall(config: InstallConfig, query: string, run: Command): string {
  const roots = scopeRoots(config.scope, 'recall')
  if (!config.recall) throw new Error('Recall is off; fix: set recall true and scope.recall explicitly')
  const block = typeof config.recall === 'object' ? config.recall.memex : undefined
  return recallSearch({ root: roots[0]!, ...(block?.binary === undefined ? {} : { binary: block.binary }), ...(block?.modelCache === undefined ? {} : { modelCache: block.modelCache }) }, query, run, 12)
}

export function collect(config: InstallConfig, run: Command, env: Env): string {
  return run(process.execPath, [join(config.folder, 'scripts/collect.mjs')], config.folder, { ...env, ...scopeEnvironment(config) })
}
