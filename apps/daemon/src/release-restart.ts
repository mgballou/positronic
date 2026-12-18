/** What a scheduled start learned from its release check, before its run opens. */
export type ReleaseCheck = {
  /** Why the run starts on the release it does, for `run.started`. */
  readonly note?: string
  /** The installed release this process must hand over to before it starts the run. */
  readonly runtime?: string
  /** Let other scheduled starts of the instance check releases again. Call it once the run holds its claim. */
  release(): Promise<void>
}

/** Asks the command that owns the scheduled start to let go of its claims and start again on `runtime`. */
export class ReleaseRestart extends Error {
  constructor(readonly runtime: string, readonly note?: string) { super('scheduled start moves to another release') }
}
