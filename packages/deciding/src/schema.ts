/**
 * §12.6 and §12.7 — the questions an install has to answer, read off the schema
 * rather than written out beside it.
 *
 * *"Because `ConfigV1` is data, the UI can generate its own editor from it —
 * which is precisely what Filament does over spatie settings. Adding a config
 * field gives you a control for free."* §12.6 asks the same of the CLI: `init`
 * *"asks only about fields with no safe default"*. Both sentences are the same
 * function, and this is it. A hand-written list of questions in `apps/cli`
 * would be a second declaration of the schema that drifts from the first — §7
 * row 19's generator-and-validator split, one layer up.
 *
 * **A field with a default is not asked about.** That is the whole rule, and it
 * is read structurally: a `default` wrapper carries a safe answer, an
 * `optional` wrapper says absent is fine, and a `literal` is a value the schema
 * supplies itself. Everything else is a question.
 *
 * The walk is structural on purpose. Reading zod's own generic types here would
 * tie this file to one library's type-level internals; reading the shape with
 * guards over `unknown` ties it to the data, which is what the schema is.
 */

/* -------------------------------------------------------------- reading -- */

type Node = Readonly<Record<string, unknown>>

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null

const at = (n: Node, key: string): unknown => n[key]

const defOf = (schema: unknown): Node | null => {
  if (!isNode(schema)) return null
  const def = at(schema, 'def')
  return isNode(def) ? def : null
}

const typeOf = (def: Node): string => {
  const t = at(def, 'type')
  return typeof t === 'string' ? t : ''
}

const describedBy = (schema: unknown): string => {
  if (!isNode(schema)) return ''
  const d = at(schema, 'description')
  return typeof d === 'string' ? d : ''
}

/** `z.number().int()` records itself as a `safeint` format check. */
function isWhole(def: Node): boolean {
  const checks = at(def, 'checks')
  if (!Array.isArray(checks)) return false
  return checks.some((c: unknown) => {
    const inner = isNode(c) ? at(c, '_zod') : null
    const d = isNode(inner) ? at(inner, 'def') : null
    if (!isNode(d)) return false
    return at(d, 'check') === 'number_format' && at(d, 'format') === 'safeint'
  })
}

/**
 * The one schema in a two-option union whose other option is `null`, or `null`
 * when the union is anything else. See M6-01 at the union branch below.
 */
function schemaBesideNull(def: Node): unknown {
  const raw = at(def, 'options')
  /** `Array.isArray` narrows `unknown` to `any[]`; `Array.from<unknown>` is what puts the types back. */
  if (!Array.isArray(raw)) return null
  const options = Array.from<unknown>(raw)
  if (options.length !== 2) return null

  const beside = options.filter((o) => {
    const d = defOf(o)
    return d === null || typeOf(d) !== 'null'
  })
  return beside.length === 1 ? (beside[0] ?? null) : null
}

function optionsOf(def: Node): readonly string[] {
  const entries = at(def, 'entries')
  return isNode(entries) ? Object.keys(entries) : []
}

/* ------------------------------------------------------------ questions -- */

/**
 * One thing an install has to say. `path` is the dotted place in the config it
 * answers, which is what makes an answer set assemblable without a second
 * mapping, and `about` is whatever the schema says about itself.
 */
export type Question =
  | { readonly path: string; readonly ask: 'text'; readonly about: string }
  | {
      readonly path: string
      readonly ask: 'number'
      readonly whole: boolean
      readonly about: string
    }
  | {
      readonly path: string
      readonly ask: 'choice'
      readonly options: readonly string[]
      readonly about: string
    }
  /** A record with keys the author names. `of` is one entry's own questions. */
  | {
      readonly path: string
      readonly ask: 'each'
      readonly of: readonly Question[]
      readonly about: string
    }
  /**
   * A shape this reader cannot render a control for. It is a **value rather
   * than a throw** (§18): a caller can say so and fall back to an editor, where
   * a crash would leave an install with no way forward at all.
   */
  | {
      readonly path: string
      readonly ask: 'opaque'
      readonly why: string
      readonly about: string
    }

const join = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`)

/**
 * Every field with no safe default, in the order the schema declares them.
 *
 * Nothing here is specific to `ConfigV1`: hand it any schema and it answers
 * about that one, which is what lets `assistant-ui` render an editor for a
 * version this build has never seen.
 */
export function questionsFor(schema: unknown, path = ''): readonly Question[] {
  const def = defOf(schema)
  if (def === null) {
    return [{ path, ask: 'opaque', why: 'not a schema', about: '' }]
  }

  const about = describedBy(schema)
  const kind = typeOf(def)

  /** A safe answer already exists, so there is nothing to ask. */
  if (kind === 'default' || kind === 'prefault' || kind === 'optional' || kind === 'nullable') {
    return []
  }
  /** The schema supplies the value itself — `version` is the one that matters. */
  if (kind === 'literal') return []

  if (kind === 'object') {
    const shape = at(def, 'shape')
    if (!isNode(shape)) return [{ path, ask: 'opaque', why: 'object with no shape', about }]
    return Object.entries(shape).flatMap(([key, field]) => questionsFor(field, join(path, key)))
  }

  if (kind === 'record') {
    return [{ path, ask: 'each', of: questionsFor(at(def, 'valueType'), ''), about }]
  }

  /**
   * **M6-01 — a union of one schema and `null` is still one question.**
   *
   * `LaneConfig.until` is `z.union([LaneDeadline, z.null()])` so a lane with no
   * cutoff stops lying with `23:59`. Read structurally that is a union, and a
   * union renders no control — which would have taken the deadline out of
   * `init`'s questions the day it gained an absent value. Nullability is not a
   * different question, so it is read as the question the other option asks,
   * carrying whatever the union says about itself.
   */
  if (kind === 'union') {
    const beside = schemaBesideNull(def)
    if (beside !== null) {
      return questionsFor(beside, path).map((q) => (about === '' ? q : { ...q, about }))
    }
  }

  if (kind === 'enum') return [{ path, ask: 'choice', options: optionsOf(def), about }]
  if (kind === 'number') return [{ path, ask: 'number', whole: isWhole(def), about }]
  if (kind === 'string') return [{ path, ask: 'text', about }]

  return [{ path, ask: 'opaque', why: `no control for a ${kind}`, about }]
}

/* -------------------------------------------------------------- answers -- */

/**
 * What an install said, on its way to being validated. It is a bare nested
 * object rather than a typed config because it is **not one yet** — the schema
 * is what turns answers into a config, and pretending otherwise here would put
 * a second validator in front of the real one.
 */
export type Answers = Record<string, unknown>

/**
 * Place one answer at its dotted path, making the objects on the way. Returns a
 * new object rather than editing the one it was handed; nothing in this package
 * mutates its arguments.
 */
export function answerAt(answers: Answers, path: string, value: unknown): Answers {
  const [head, ...rest] = path.split('.')
  if (head === undefined || head === '') return answers
  if (rest.length === 0) return { ...answers, [head]: value }

  const existing = answers[head]
  const nested: Answers = isNode(existing) ? { ...existing } : {}
  return { ...answers, [head]: answerAt(nested, rest.join('.'), value) }
}
