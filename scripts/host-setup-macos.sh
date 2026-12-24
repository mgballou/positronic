#!/bin/sh
# One-time setup of a macOS agent host; see docs/second-host.md.
#
#   sh host-setup-macos.sh <work-root> <claude-config-dir> <codex-home>
#
# It creates those three folders and nothing else, checks the tools, and prints
# what is missing. It signs in to nothing and never reads or writes files in
# ~/.claude or ~/.codex. Steps it marks "by hand" need a person.
set -eu

if [ "$#" -ne 3 ]; then
  echo "usage: sh host-setup-macos.sh <work-root> <claude-config-dir> <codex-home>" >&2
  exit 2
fi

# A non-interactive shell has a short PATH.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"

# Keep this directory check in sync with packages/hosts/src/folders.ts.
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
    parent_path=${1%/*}
    parent=$(physical_folder "${parent_path:-/}") || return 1
    case "${1##*/}" in
      ''|.) printf '%s\n' "$parent" ;;
      *) printf '%s/%s\n' "${parent%/}" "${1##*/}" ;;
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
        "${destination%/}/"*) echo "give the agents their own folder, outside the default folders" >&2; return 2 ;;
      esac
    fi
  done
  printf '%s\n' "$folder"
)

work_root=$(agent_folder "$1")
claude_dir=$(agent_folder "$2")
codex_dir=$(agent_folder "$3")
missing=0

report() {
  echo "missing: $1"
  missing=$((missing + 1))
}

mkdir -p "$work_root" "$claude_dir" "$codex_dir"
echo "folders ready"

command -v git >/dev/null 2>&1 || report "git (by hand: xcode-select --install)"
command -v node >/dev/null 2>&1 || report "node (by hand: install Node)"
if command -v herdr >/dev/null 2>&1; then
  echo "pane control: herdr (by hand: start 'herdr --session <session> server' in a terminal on this Mac)"
elif command -v tmux >/dev/null 2>&1; then
  echo "pane control: tmux (by hand: run 'tmux new-session -d -s keep' in a terminal on this Mac)"
else
  report "herdr or tmux (by hand: install one)"
fi
command -v claude >/dev/null 2>&1 || report "claude, for Claude Code rows (by hand: install Claude Code)"
command -v codex >/dev/null 2>&1 || report "codex, for Codex rows (by hand: install Codex)"

# Existence only: the files are never opened.
[ -f "$claude_dir/.claude.json" ] || report "Claude sign-in (by hand: CLAUDE_CONFIG_DIR='$claude_dir' claude)"
[ -f "$codex_dir/auth.json" ] || report "Codex sign-in, for Codex rows (by hand: CODEX_HOME='$codex_dir' codex login)"

echo "by hand: turn on Remote Login for this user and add the other machine's public key to ~/.ssh/authorized_keys"
if [ "$missing" -ne 0 ]; then
  echo "$missing missing"
  exit 1
fi
echo "ready"
