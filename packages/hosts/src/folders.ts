import type { HostConfig } from './config.js'
import { pathWord } from './transport.js'
import type { Shell } from './transport.js'

// Keep this directory check in sync with scripts/host-setup-macos.sh.
const GUARD = `
# Resolve existing directories physically, and resolve missing leaves against
# their nearest existing parent. A dangling link is not a missing directory.
physical_folder() (
  case "$1" in
    /*) ;;
    *) return 1 ;;
  esac
  case "$1/" in
    */../*) return 1 ;;
  esac
  if [ -d "$1" ]; then
    CDPATH= cd -P "$1" && pwd -P
  elif [ -e "$1" ] || [ -L "$1" ]; then
    return 1
  else
    parent_path=\${1%/*}
    parent=$(physical_folder "\${parent_path:-/}") || return 1
    case "\${1##*/}" in
      ''|.) printf '%s\\n' "$parent" ;;
      *) printf '%s/%s\\n' "\${parent%/}" "\${1##*/}" ;;
    esac
  fi
)

agent_folder() (
  folder=$(physical_folder "$1") || {
    echo "cannot resolve an agent folder" >&2
    return 2
  }
  physical_home=$(physical_folder "$HOME") || return 2
  for default in "$physical_home/.claude" "$physical_home/.codex"; do
    case "$folder/" in
      "$default/"*) echo "give the agents their own folder, outside the default folders" >&2; return 2 ;;
    esac
    if [ -d "$default" ]; then
      destination=$(physical_folder "$default") || return 2
      case "$folder/" in
        "\${destination%/}/"*) echo "give the agents their own folder, outside the default folders" >&2; return 2 ;;
      esac
    fi
  done
  printf '%s\\n' "$folder"
)
`

/** Check the paths on the host before creating folders or probing sign-ins. */
export function checkedFolders(shell: Shell, host: HostConfig) {
  const script = ['set -e', GUARD, ...[host.workRoot!, host.claudeConfigDir!, host.codexHome!]
    .map((path) => `agent_folder ${pathWord(path)}`)].join('\n')
  const paths = shell(host, script).replace(/\n$/, '').split('\n')
  const [workRoot, claudeConfigDir, codexHome] = paths
  if (paths.length !== 3 || paths.some((path) => !path.startsWith('/'))) {
    throw new Error('the host did not report three absolute agent folders')
  }
  return { workRoot: workRoot!, claudeConfigDir: claudeConfigDir!, codexHome: codexHome! }
}
