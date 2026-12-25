import { z } from 'zod'

const NAME = /^[a-z][a-z0-9_-]{0,23}$/
/** No leading dash, so neither value can be read as an `ssh` option. */
const USER = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9.:_-]*$/

/** A folder on a host: absolute or under that user's home, with nothing a shell or a path could bend. */
const hostPath = z.string()
  .regex(/^(?:\/|~\/)[A-Za-z0-9 _.@/<>-]*$/, 'must be absolute or start with ~/, using letters, digits, spaces and _ . @ - only')
  .refine((path) => !path.split('/').includes('..'), 'must not contain ..')
  .transform((path) => {
    const [root, ...parts] = path.split('/')
    return `${root}/${parts.filter((part) => part !== '' && part !== '.').join('/')}`
  })

/** The owner's own sign-in folders. An agent never gets one of these. */
const isDefaultDir = (path: string, name: string): boolean =>
  new RegExp(`^(?:~|/root|/(?:home|Users)/[^/]+)/\\${name}(?:/|$)`).test(path)

const count = z.number().int().nonnegative()

const HostSchema = z.strictObject({
  name: z.string().regex(NAME, 'must be a lowercase plain name, at most 24 characters'),
  reach: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('local') }),
    z.strictObject({
      kind: z.literal('ssh'),
      address: z.string().regex(ADDRESS, 'must be a host name or IP address'),
      user: z.string().regex(USER, 'must be a user name'),
    }),
  ]),
  os: z.enum(['linux', 'macos']),
  workRoot: hostPath.optional(),
  claudeConfigDir: hostPath.optional(),
  codexHome: hostPath.optional(),
  reserveMiB: count,
  agentNeedMiB: count.positive(),
  maxAgents: count,
  graceMinutes: z.number().positive().default(15),
}).superRefine((host, context) => {
  const issue = (key: string, message: string): void => { context.addIssue({ code: 'custom', path: [key], message }) }
  for (const key of ['workRoot', 'claudeConfigDir', 'codexHome'] as const) {
    if (host.reach.kind === 'ssh' && host[key] === undefined) issue(key, 'is required for an ssh host')
    if (host.reach.kind === 'local' && host[key] !== undefined) issue(key, 'is only for an ssh host')
  }
  for (const key of ['workRoot', 'claudeConfigDir', 'codexHome'] as const) {
    const path = host[key]
    if (path !== undefined && (isDefaultDir(path, '.claude') || isDefaultDir(path, '.codex'))) {
      issue(key, 'must be outside the default ~/.claude and ~/.codex folders')
    }
  }
})

const HostsSchema = z.array(HostSchema).superRefine((hosts, context) => {
  if (hosts.length === 0) return
  if (new Set(hosts.map((host) => host.name)).size !== hosts.length) {
    context.addIssue({ code: 'custom', path: [], message: 'names must be unique' })
  }
  if (hosts.filter((host) => host.reach.kind === 'local').length !== 1) {
    context.addIssue({ code: 'custom', path: [], message: 'exactly one host must have reach.kind "local"' })
  }
})

export type HostConfig = z.output<typeof HostSchema>

/** The configured hosts, or an error that names the first key at fault. */
export function parseHosts(value: unknown): readonly HostConfig[] {
  if (value === undefined) return []
  const parsed = HostsSchema.safeParse(value)
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues[0]!
  const key = issue.path.reduce<string>((path, part) =>
    typeof part === 'number' ? `${path}[${String(part)}]` : `${path}.${String(part)}`, 'hosts')
  throw new Error(`Invalid ${key}: ${issue.message}; fix: edit positronic.config.json`)
}
