/**
 * The hold the daemon puts on a waiting row whose `cwd` does not exist. Pure: the daemon
 * looks at the disk (`missing-folder-gate.ts`), and `decide` and the recap read the hold.
 */

/** Every such hold starts with this, so a gate knows its own and the recap can group it. */
export const MISSING_FOLDER_HOLD_PREFIX = 'missing-folder'

export const isMissingFolderHold = (why: string): boolean => why.startsWith(MISSING_FOLDER_HOLD_PREFIX)
