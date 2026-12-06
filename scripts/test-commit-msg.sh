#!/bin/sh
set -eu

# Git exports these to hooks; the scratch repos below must not inherit them.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
if [ ! -f "$root/.githooks/commit-msg" ] || [ ! -x "$root/.githooks/commit-msg" ]; then
  echo 'commit-msg test: .githooks/commit-msg is missing or not executable' >&2
  exit 1
fi

temporary_directory=$(mktemp -d)
temporary_path=$(CDPATH= cd -- "$temporary_directory" && pwd -P)
case "$temporary_path/" in
  "$root/"*)
    echo "commit-msg test: scratch path is inside the repository: $temporary_path" >&2
    exit 1
    ;;
esac
trap 'rm -rf "$temporary_directory"' EXIT HUP INT TERM
# No test may read the real list through the default location.
export XDG_CONFIG_HOME="$temporary_directory/xdg"
# Nor through a `positronic.nameListFile` in the global or system Git config.
: > "$temporary_directory/gitconfig"
export GIT_CONFIG_GLOBAL="$temporary_directory/gitconfig" GIT_CONFIG_NOSYSTEM=1
unset POSITRONIC_NAME_LIST_FILE
repository="$temporary_directory/repository"
mkdir "$repository"
git -C "$repository" init -q
git -C "$repository" config user.name 'Commit hook test'
git -C "$repository" config user.email 'commit-hook-test@example.invalid'
git -C "$repository" config core.hooksPath "$root/.githooks"
printf '%s\n' 'tracked content' > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -q -m 'baseline commit'
check_refused() {
  label=$1
  shift
  baseline=$(git -C "$repository" rev-parse HEAD)
  if git -C "$repository" commit --allow-empty -q "$@" >"$temporary_directory/output" 2>&1; then
    echo "commit-msg test: Git accepted $label" >&2
    exit 1
  fi
  if [ "$(git -C "$repository" rev-parse HEAD)" != "$baseline" ]; then
    echo "commit-msg test: Git created a commit for $label" >&2
    exit 1
  fi
}

check_file_refused() {
  label=$1
  message=$2
  shift 2
  printf '%s\n' "$message" > "$temporary_directory/message"
  check_refused "$label" -F "$temporary_directory/message" "$@"
}

check_file_refused co-authored-by 'Co-Authored-By: Claude Opus <noreply@example.invalid>'
check_file_refused anthropic-domain 'Co-Authored-By: Human <anthropic.com>'
check_file_refused generated-with 'Generated with [Claude Code]'
check_file_refused generated-footer '🤖 Generated with Claude Code'
check_file_refused mixed-case 'cO-aUtHoReD-bY: cLaUdE'
check_file_refused session-marker 'cLaUdE-sEsSiOn: saved-session'
check_file_refused session-url 'https://claude.ai/code/session_1'

scissors_message=$(printf '%s\n' 'A safe subject.' '' '------------------------ >8 ------------------------' '' 'Co-Authored-By: Claude')
check_file_refused scissors-file "$scissors_message"
check_refused scissors-message -m "$scissors_message"
commented_scissors=$(printf '%s\n' 'A safe subject.' '' '# ------------------------ >8 ------------------------' '' 'Co-Authored-By: Claude')
check_file_refused commented-scissors-file "$commented_scissors"
check_refused commented-scissors-message -m "$commented_scissors"
check_file_refused scissors-verbatim "$commented_scissors" --cleanup=verbatim
check_file_refused scissors-whitespace "$commented_scissors" --cleanup=whitespace
check_file_refused scissors-option-with-file "$commented_scissors" --cleanup=scissors
git -C "$repository" config commit.cleanup scissors
check_file_refused scissors-config-with-file "$commented_scissors"
git -C "$repository" config --unset commit.cleanup

if "$root/.githooks/commit-msg" "$temporary_directory/missing-message"; then
  echo 'commit-msg test: an unreadable message was accepted' >&2
  exit 1
fi

printf '%s\n' 'Ordinary message mentioning the attribution rule.' > "$temporary_directory/message"
git -C "$repository" commit --allow-empty -q -F "$temporary_directory/message"

cat > "$temporary_directory/editor.py" <<'PY'
#!/usr/bin/env python3
from pathlib import Path
import os
import sys
message = Path(sys.argv[1])
text = message.read_text()
marker = '# ------------------------ >8 ------------------------'
if os.environ.get('HOOK_TEST_TRAILER'):
    assert marker in text, 'Git did not supply its scissors marker'
    text = text.replace(marker, marker + '\nCo-Authored-By: Claude', 1)
if os.environ.get('HOOK_TEST_CONTEXT'):
    assert '\n Co-Authored-By: Claude\n' in text, 'Missing real diff context'
message.write_text('Safe edited message.\n\n' + text)
PY
chmod +x "$temporary_directory/editor.py"
printf '%s\n' 'Co-Authored-By: Claude' 'Generated with Claude Code' 'https://claude.ai/code/session_1' > "$repository/attribution-examples.txt"
git -C "$repository" add attribution-examples.txt
HOOK_TEST_TRAILER=1 GIT_EDITOR="$temporary_directory/editor.py" git -C "$repository" commit -q -v
if [ "$(git -C "$repository" log -1 --format=%B)" != 'Safe edited message.' ]; then
  echo 'commit-msg test: verbose diff was retained in the stored commit message' >&2
  exit 1
fi
HOOK_TEST_TRAILER=1 GIT_EDITOR="$temporary_directory/editor.py" git -C "$repository" commit --allow-empty -q --cleanup=scissors
if [ "$(git -C "$repository" log -1 --format=%B)" != 'Safe edited message.' ]; then
  echo 'commit-msg test: editor scissors cleanup did not preserve the intended message' >&2
  exit 1
fi

# Change a line adjacent to the example so the prohibited-looking line is real
# diff context (one leading space), rather than an added line (a leading plus).
printf '%s\n' 'Added explanation.' 'Co-Authored-By: Claude' 'Generated with Claude Code' 'https://claude.ai/code/session_1' > "$repository/attribution-examples.txt"
git -C "$repository" add attribution-examples.txt
HOOK_TEST_CONTEXT=1 GIT_EDITOR="$temporary_directory/editor.py" git -C "$repository" commit -q -v
if [ "$(git -C "$repository" log -1 --format=%B)" != 'Safe edited message.' ]; then
  echo 'commit-msg test: verbose context entered the stored message' >&2
  exit 1
fi

git -C "$repository" config commit.cleanup scissors
HOOK_TEST_TRAILER=1 GIT_EDITOR="$temporary_directory/editor.py" git -C "$repository" commit --allow-empty -q
if [ "$(git -C "$repository" log -1 --format=%B)" != 'Safe edited message.' ]; then
  echo 'commit-msg test: configured editor scissors cleanup retained attribution' >&2
  exit 1
fi
check_file_refused explicit-whitespace-overrides-config "$commented_scissors" --cleanup=whitespace
check_file_refused explicit-verbatim-overrides-config "$commented_scissors" --cleanup=verbatim
git -C "$repository" config --unset commit.cleanup

# A leading space is ordinary body text, never an attribution trailer.
printf '%s\n' 'A safe subject.' '' ' Co-Authored-By: Claude' > "$temporary_directory/message"
git -C "$repository" commit --allow-empty -q -F "$temporary_directory/message"
case "$(git -C "$repository" log -1 --format=%B)" in
  *'
 Co-Authored-By: Claude') ;;
  *)
  echo 'commit-msg test: indented body text was not preserved' >&2
  exit 1
  ;;
esac

# A listed name in the message is refused; a clean message passes. Lists hold stand-ins only.
name_marker="restricted-name-test-$$"
printf '%s\n' "$name_marker" > "$temporary_directory/name-list"
printf '%s\n' unrelated-stand-in > "$temporary_directory/stand-in-list"
name_commit() {
  POSITRONIC_NAME_LIST_FILE="$1" git -C "$repository" commit --allow-empty -q -m "$2" >"$temporary_directory/name-output" 2>&1
}
if ! name_commit "$temporary_directory/name-list" 'A clean subject.'; then
  cat "$temporary_directory/name-output" >&2
  echo 'commit-msg test: a clean message was refused' >&2
  exit 1
fi
if name_commit "$temporary_directory/name-list" "Mention $(printf '%s' "$name_marker" | tr '[:lower:]' '[:upper:]') here"; then
  echo 'commit-msg test: a message with a listed name was accepted' >&2
  exit 1
fi
if grep -F -i "$name_marker" "$temporary_directory/name-output" >/dev/null; then
  echo 'commit-msg test: refusal output exposed the listed name' >&2
  exit 1
fi
# A byte order mark before the first entry does not hide it, as in the Node scanner.
printf '\357\273\277%s\n' "$name_marker" > "$temporary_directory/bom-list"
if name_commit "$temporary_directory/bom-list" "Mention $name_marker here"; then
  echo 'commit-msg test: a byte order mark hid the first name in the list' >&2
  exit 1
fi
grep -F 'refused a restricted name' "$temporary_directory/name-output" >/dev/null
# A stand-in list in the environment must not hide a name from the list Git names.
git -C "$repository" config positronic.nameListFile "$temporary_directory/name-list"
if name_commit "$temporary_directory/stand-in-list" "Mention $name_marker here"; then
  echo 'commit-msg test: a stand-in list in the environment hid a name from the configured list' >&2
  exit 1
fi
# A named list with no names refuses the commit even when another list has names.
: > "$temporary_directory/empty-list"
if name_commit "$temporary_directory/empty-list" 'A clean subject.'; then
  echo 'commit-msg test: an empty named list was accepted while another list had names' >&2
  exit 1
fi
grep -F 'has no names' "$temporary_directory/name-output" >/dev/null
# A `~` in the Git setting expands to the home directory.
git -C "$repository" config positronic.nameListFile '~/name-list'
if (HOME="$temporary_directory"; export HOME; name_commit "$temporary_directory/stand-in-list" "Mention $name_marker here"); then
  echo 'commit-msg test: a name in the list a ~ path names was accepted' >&2
  exit 1
fi
grep -F 'refused a restricted name' "$temporary_directory/name-output" >/dev/null
# A `~user` Git cannot expand is a list that cannot be read, not a reason to skip it.
git -C "$repository" config positronic.nameListFile '~no-such-user-for-name-scan/name-list'
if name_commit "$temporary_directory/stand-in-list" 'A clean subject.'; then
  echo 'commit-msg test: a Git setting that cannot be expanded was skipped' >&2
  exit 1
fi
grep -F 'cannot be read' "$temporary_directory/name-output" >/dev/null
git -C "$repository" config --unset positronic.nameListFile
# A set list that cannot be read refuses the commit.
if name_commit "$temporary_directory/missing-list" 'A clean subject.'; then
  echo 'commit-msg test: an unreadable name list was accepted' >&2
  exit 1
fi
# With no list anywhere the hook warns and allows; pre-push refuses.
if ! git -C "$repository" commit --allow-empty -q -m 'A clean subject.' >"$temporary_directory/name-output" 2>&1; then
  echo 'commit-msg test: a commit with no name list configured was refused' >&2
  exit 1
fi
grep -F 'no name list is configured' "$temporary_directory/name-output" >/dev/null

echo 'commit-msg test passed: -F/-m scissors refused; verbose/editor scissors and diff context accepted; stored messages verified.'
