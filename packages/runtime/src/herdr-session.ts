declare const herdrSessionBrand: unique symbol

/**
 * The only module that names the herdr program. `scripts/check-herdr-session.ts`
 * fails the lint for the name anywhere else, so every herdr call goes through
 * here and names its instance's session (ADR 0016).
 */
const HERDR = 'herdr'

/** The session rule `positronic.config.json` enforces; an empty or flag-like value would reach herdr's default. */
const SESSION = /^[a-z][a-z0-9_-]{0,31}$/

/** A herdr session derived from one instance's configuration. */
export type HerdrSession = string & { readonly [herdrSessionBrand]: true }

/** The session field shared by the instance configs that make herdr calls. */
export interface HerdrInstanceConfig {
  readonly session: string
}

/** One herdr process invocation, ready for `spawn` or `execFile`. */
export interface HerdrCall {
  readonly program: string
  readonly args: string[]
}

/** Runs a program and returns its output; the CLI's `Command` fits. */
export type HerdrRun = (program: string, args: string[]) => string

function checkSession(session: unknown): void {
  if (typeof session !== 'string' || !SESSION.test(session)) {
    throw new Error(`Invalid herdr session ${JSON.stringify(session)}; fix: set session in positronic.config.json`)
  }
}

/** Bind a herdr session to the config that owns it. */
export function herdrSession(config: HerdrInstanceConfig): HerdrSession {
  checkSession(config.session)
  return config.session as HerdrSession
}

/** Build arguments that explicitly route a herdr call to its instance session. */
export function herdrArgs(session: HerdrSession, ...args: string[]): string[] {
  checkSession(session)
  return ['--session', session, ...args]
}

/** A herdr invocation in one session, for callers that spawn rather than run. */
export function herdrCall(session: HerdrSession, ...args: string[]): HerdrCall {
  return { program: HERDR, args: herdrArgs(session, ...args) }
}

/** Run one herdr call in its instance session. */
export function runHerdr(run: HerdrRun, session: HerdrSession, ...args: string[]): string {
  const call = herdrCall(session, ...args)
  return run(call.program, call.args)
}

/** `herdr --version`, the one call that reads no session. */
export function herdrVersionCall(): HerdrCall {
  return { program: HERDR, args: ['--version'] }
}
