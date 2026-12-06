/**
 * Typed errors with static factories (§13.1 of the architectural sensibility).
 * Nothing in this package throws a base error class with a hand-written string.
 */

export abstract class CoreError extends Error {
  abstract readonly kind: string
}

export class InvalidIdentifier extends CoreError {
  readonly kind = 'invalid-identifier'

  private constructor(message: string) {
    super(message)
    this.name = 'InvalidIdentifier'
  }

  static empty(what: string): InvalidIdentifier {
    return new InvalidIdentifier(`${what} may not be empty.`)
  }

  static padded(what: string, value: string): InvalidIdentifier {
    return new InvalidIdentifier(
      `${what} may not carry surrounding space: ${JSON.stringify(value)}.`,
    )
  }
}

export class InvalidQuantity extends CoreError {
  readonly kind = 'invalid-quantity'

  private constructor(message: string) {
    super(message)
    this.name = 'InvalidQuantity'
  }

  static notFinite(what: string, value: number): InvalidQuantity {
    return new InvalidQuantity(`${what} must be a finite number, got ${value}.`)
  }

  static negative(what: string, value: number): InvalidQuantity {
    return new InvalidQuantity(`${what} may not be negative, got ${value}.`)
  }

  static outOfRange(what: string, value: number, low: number, high: number): InvalidQuantity {
    return new InvalidQuantity(`${what} must be within ${low}…${high}, got ${value}.`)
  }

  static notInteger(what: string, value: number): InvalidQuantity {
    return new InvalidQuantity(`${what} must be a whole number, got ${value}.`)
  }
}

export class InvalidPath extends CoreError {
  readonly kind = 'invalid-path'

  private constructor(message: string) {
    super(message)
    this.name = 'InvalidPath'
  }

  static notAbsolute(value: string): InvalidPath {
    return new InvalidPath(
      `An absolute path must begin with "/", got ${JSON.stringify(value)}.`,
    )
  }

  static notAUrl(value: string): InvalidPath {
    return new InvalidPath(`A url must carry a scheme, got ${JSON.stringify(value)}.`)
  }
}

/**
 * Thrown by a declared-but-unwritten seam. §14 requires the 23 August fixture
 * committed red before the code it grades exists, so the fixture's bindings
 * have to be callable and have to fail.
 */
export class NotImplemented extends CoreError {
  readonly kind = 'not-implemented'

  private constructor(message: string) {
    super(message)
    this.name = 'NotImplemented'
  }

  static yet(what: string): NotImplemented {
    return new NotImplemented(`${what} is declared but not implemented yet.`)
  }
}

/**
 * §9 — a truncated **final** line is expected and is dropped on replay. A line
 * that does not parse anywhere else is a hole in the middle of the log, which
 * is not what a crash mid-write produces, so it is a real error.
 */
export class MalformedLogLine extends CoreError {
  readonly kind = 'malformed-log-line'

  private constructor(message: string) {
    super(message)
    this.name = 'MalformedLogLine'
  }

  static unparseable(line: number): MalformedLogLine {
    return new MalformedLogLine(`Line ${line} of the log is not JSON, and it is not the last.`)
  }

  static notAnObject(line: number): MalformedLogLine {
    return new MalformedLogLine(
      `Line ${line} of the log parsed to something that is not an event.`,
    )
  }

  static noKind(line: number): MalformedLogLine {
    return new MalformedLogLine(`Line ${line} of the log carries no event kind.`)
  }

  static unknownKind(line: number, kind: string): MalformedLogLine {
    return new MalformedLogLine(
      `Line ${line} of the log names an event kind this does not know: ${JSON.stringify(kind)}.`,
    )
  }
}

export class UnreadableClockFace extends CoreError {
  readonly kind = 'unreadable-clock-face'

  private constructor(message: string) {
    super(message)
    this.name = 'UnreadableClockFace'
  }

  static painted(face: string): UnreadableClockFace {
    return new UnreadableClockFace(
      `The status bar painted a reset face this does not read: ${JSON.stringify(face)}.`,
    )
  }
}

/**
 * A prompt slot the template needs and the caller did not supply. §5.3's
 * templates are contracts, and a blank in a rendered prompt is worse than a
 * refusal: an agent acts on it.
 */
export class MissingPromptSlot extends CoreError {
  readonly kind = 'missing-prompt-slot'

  private constructor(message: string) {
    super(message)
    this.name = 'MissingPromptSlot'
  }

  static forTemplate(prompt: string, slot: string): MissingPromptSlot {
    return new MissingPromptSlot(
      `The ${prompt} prompt needs a ${JSON.stringify(slot)} slot and none was given.`,
    )
  }
}

/**
 * A slot the caller supplied and the template does not use. That means the two
 * disagree about the contract, which is §7 row 19 in miniature — a generator
 * and a validator drifting apart — and that row was dissolved by refusing the
 * drift rather than tolerating it.
 */
export class UnexpectedPromptSlot extends CoreError {
  readonly kind = 'unexpected-prompt-slot'

  private constructor(message: string) {
    super(message)
    this.name = 'UnexpectedPromptSlot'
  }

  static forTemplate(prompt: string, slot: string): UnexpectedPromptSlot {
    return new UnexpectedPromptSlot(
      `The ${prompt} prompt has no ${JSON.stringify(slot)} slot to fill.`,
    )
  }
}

export class ConfigRefused extends CoreError {
  readonly kind = 'config-refused'

  private constructor(message: string) {
    super(message)
    this.name = 'ConfigRefused'
  }

  static notAnObject(): ConfigRefused {
    return new ConfigRefused('A config is a JSON object.')
  }

  static fromTheFuture(found: number, known: number): ConfigRefused {
    return new ConfigRefused(
      `This config is version ${found} and this build understands ${known}. ` +
        'Upgrade the core rather than reading it half-way.',
    )
  }

  static noPathForward(found: number, known: number): ConfigRefused {
    return new ConfigRefused(
      `No migration leads from version ${found} to ${known}. The chain has a gap.`,
    )
  }

  static invalid(detail: string): ConfigRefused {
    return new ConfigRefused(`This config does not match the schema:\n${detail}`)
  }
}
