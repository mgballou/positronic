import type { HostConfig } from './config.js'
import { checkedFolders } from './folders.js'
import { probeMultiplexer, herdrProgram } from './panes.js'
import type { HostSeen, Placed } from './store.js'
import { HostUnreachable, quote } from './transport.js'
import type { Shell } from './transport.js'

const when = (at: number): string => new Date(at).toISOString()

function readingText(seen: HostSeen | undefined): string {
  if (seen === undefined) return 'no reading yet'
  const reading = seen.reading
  const text = reading.kind === 'ok' ? `${String(reading.freeMiB)} MiB free`
    : reading.kind === 'pressure' ? `${String(reading.freeMiB)} MiB free, memory pressure ${reading.level}`
      : reading.kind === 'unreachable' ? 'unreachable' : 'memory reading unreadable'
  return `${text} at ${when(seen.at)}${seen.refusal === null ? '' : `; refused: ${seen.refusal}`}`
}

/** What `status` prints about the hosts: each one's last reading, then each agent's host. */
export function statusText(
  hosts: readonly HostConfig[], seen: Readonly<Record<string, HostSeen>>, records: readonly Placed[],
): string {
  if (hosts.length === 0) return ''
  const running = records.filter((record) => !record.ended || record.stopPending)
  const hostLines = hosts.map((host) => `host ${host.name} (${host.reach.kind}, ${host.os}): ${readingText(seen[host.name])}`)
  const agentLines = running.map((record) => {
    const note = record.stopPending ? '; its pane is still to be closed'
      : record.unreachableSince === null ? '' : `; no answer since ${when(record.unreachableSince)}`
    return `agent ${record.task} on ${record.host}${note}`
  })
  return `${[...hostLines, ...agentLines].join('\n')}\n`
}

export type HostCheck = {
  readonly name: string
  readonly ok: boolean
  /** What is wrong, and the one step that fixes it. Never any file's content. */
  readonly why?: string
  readonly fix?: string
}

const succeeds = (shell: Shell, host: HostConfig, script: string): boolean => {
  try { shell(host, script); return true } catch { return false }
}

/** Exit 0 only when the folder's `.claude.json` records an account. It prints nothing. */
const SIGNED_IN = "const fs = require('fs'); const state = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); process.exit(state.oauthAccount && state.oauthAccount.accountUuid ? 0 : 1)"

function reach(shell: Shell, host: HostConfig): HostCheck {
  const name = `host ${host.name} reachable`
  try {
    shell(host, 'true')
    return { name, ok: true }
  } catch (error) {
    const user = host.reach.kind === 'ssh' ? host.reach.user : ''
    return {
      name, ok: false, why: error instanceof HostUnreachable ? error.message : 'the host did not run a command',
      fix: `turn on remote login for ${user}, add this machine's public key to that user's authorized_keys, and connect once by hand to record the host key`,
    }
  }
}

/** The checks `doctor` runs on one ssh host. An unreachable host gets no further check. */
export function hostChecks(shell: Shell, host: HostConfig, session: string, harnesses: readonly string[]): HostCheck[] {
  if (host.reach.kind !== 'ssh') return []
  const first = reach(shell, host)
  if (!first.ok) return [first]
  const check = (name: string, script: string, why: string, fix: string): HostCheck =>
    succeeds(shell, host, script) ? { name: `host ${host.name} ${name}`, ok: true } : { name: `host ${host.name} ${name}`, ok: false, why, fix }
  const kernel = host.os === 'macos' ? 'Darwin' : 'Linux'
  const checks = [
    first,
    check('os', `[ "$(uname -s)" = ${quote(kernel)} ]`, `it is not ${host.os}`, 'set os to the kind of machine this is'),
    check('git', 'command -v git >/dev/null', 'git is not installed', 'install git on the host'),
    check('node', 'command -v node >/dev/null', 'node is not installed', 'install Node on the host'),
    paneCheck(shell, host, session),
  ]
  let folders: ReturnType<typeof checkedFolders>
  try {
    folders = checkedFolders(shell, host)
  } catch {
    return [...checks, {
      name: `host ${host.name} config folders`, ok: false,
      why: 'the work root and config folders must resolve outside the default folders',
      fix: 'set workRoot, claudeConfigDir and codexHome to separate agent folders on the host',
    }]
  }
  const { workRoot, claudeConfigDir, codexHome } = folders
  checks.push(
    check('work root', `[ -d ${quote(workRoot)} ]`, 'the work root is missing', 'run scripts/host-setup-macos.sh on the host, or create the folder'),
    check('config folders', `[ -d ${quote(claudeConfigDir)} ] && [ -d ${quote(codexHome)} ]`, 'claudeConfigDir or codexHome is missing', 'run scripts/host-setup-macos.sh on the host, or create both folders'),
  )
  if (harnesses.includes('claude')) {
    checks.push(
      check('claude', 'command -v claude >/dev/null', 'claude is not installed', 'install Claude Code on the host'),
      check('claude sign-in', `node -e ${quote(SIGNED_IN)} ${quote(`${claudeConfigDir}/.claude.json`)}`, 'the agent config folder has no sign-in', `on the host, run: CLAUDE_CONFIG_DIR=${host.claudeConfigDir!} claude, then sign in`),
    )
  }
  if (harnesses.includes('codex')) {
    checks.push(
      check('codex', 'command -v codex >/dev/null', 'codex is not installed', 'install Codex on the host'),
      check('codex sign-in', `[ -f ${quote(`${codexHome}/auth.json`)} ]`, 'the agent Codex home has no sign-in', `on the host, run: CODEX_HOME=${host.codexHome!} codex login`),
    )
  }
  return checks
}

function paneCheck(shell: Shell, host: HostConfig, session: string): HostCheck {
  try {
    const mux = probeMultiplexer(shell, host, session)
    return { name: `host ${host.name} pane control (${mux === 'tmux' ? mux : herdrProgram()})`, ok: true }
  } catch {
    return {
      name: `host ${host.name} pane control`, ok: false, why: `no ${herdrProgram()} server answers and tmux is not installed`,
      fix: `on the host, start ${herdrProgram()} for session ${session}, or install tmux`,
    }
  }
}
