/**
 * **Whether a row on a harness with no recorded trust check may start in its folder** (FM-PM-02).
 *
 * Codex is held at claim on its own `config.toml`, and Claude Code and agy have
 * trust written before their start. Cursor, Copilot, OpenCode and Pi have no
 * trust store or trust screen anybody recorded, so nothing can tell whether
 * they will stop on a trust prompt. Such a row starts only in the instance
 * folder, which `init` asks the person to trust, or in a folder listed under
 * `trustedFolders` in `positronic.config.json`. Anything else is held at claim.
 *
 * Pure: the daemon resolves real paths and passes every spelling of each in.
 */

import type { TaskAgentKind } from './config.js'

/** Every hold this module writes starts with this, so its gate knows its own. */
export const FOLDER_TRUST_HOLD_PREFIX = 'trust-folder'

export const isFolderTrustHold = (why: string): boolean => why.startsWith(FOLDER_TRUST_HOLD_PREFIX)

/** The task harnesses whose own folder trust is unrecorded. */
export const UNRECORDED_TRUST_KINDS: readonly TaskAgentKind[] = ['cursor', 'copilot', 'opencode', 'pi']

export const isUnrecordedTrustKind = (kind: string): kind is TaskAgentKind =>
  (UNRECORDED_TRUST_KINDS as readonly string[]).includes(kind)

/** The config key a person lists a trusted folder under. */
export const TRUSTED_FOLDERS_KEY = 'trustedFolders'

export type FolderTrustVerdict =
  | { readonly trusted: true; readonly why: string }
  | { readonly trusted: false; readonly why: string }

const bare = (path: string): string => (path.length > 1 ? path.replace(/\/+$/, '') : path)

export const folderTrustFor = (input: {
  readonly kind: TaskAgentKind
  /** The row's folder: as written first, then any real path it resolves to. */
  readonly cwd: readonly string[]
  readonly instanceFolder: readonly string[]
  /** Each listed folder, as written and as resolved. */
  readonly trustedFolders: readonly string[]
  /** `positronic.config.json`, named in the hold so the person knows which file to edit. */
  readonly configFile: string
}): FolderTrustVerdict => {
  const [shown = ''] = input.cwd
  if (!UNRECORDED_TRUST_KINDS.includes(input.kind)) return { trusted: true, why: `${input.kind} has a trust check of its own` }
  const cwd = new Set(input.cwd.map(bare))
  if (input.instanceFolder.map(bare).some((path) => cwd.has(path))) return { trusted: true, why: `${shown} is the instance folder` }
  if (input.trustedFolders.map(bare).some((path) => cwd.has(path))) return { trusted: true, why: `${shown} is listed in ${TRUSTED_FOLDERS_KEY}` }
  return {
    trusted: false,
    why: `${FOLDER_TRUST_HOLD_PREFIX}: ${input.kind} has no recorded folder trust check, and ${shown} is neither the instance ` +
      `folder nor listed as trusted. To run it there, list the folder under "${TRUSTED_FOLDERS_KEY}" in ${input.configFile}, ` +
      `for example: "${TRUSTED_FOLDERS_KEY}": [${JSON.stringify(shown)}]`,
  }
}
