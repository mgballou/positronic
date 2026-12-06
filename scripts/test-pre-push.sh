#!/bin/sh
set -eu

# Git exports these to hooks; the scratch repos below must not inherit them.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
assert_outside_repo() {
  scratch_path=$(CDPATH= cd -- "$1" && pwd -P)
  case "$scratch_path/" in
    "$root/"*)
      echo "pre-push test: scratch path is inside the repository: $scratch_path" >&2
      exit 1
      ;;
  esac
}

temporary_directory=$(mktemp -d)
repository=$(mktemp -d)
push_repository=$(mktemp -d)
remote=$(mktemp -d)
worktree=$(mktemp -d)
bin_directory=$(mktemp -d)
scope_repository=$(mktemp -d)
assert_outside_repo "$temporary_directory"
assert_outside_repo "$repository"
assert_outside_repo "$push_repository"
assert_outside_repo "$remote"
assert_outside_repo "$worktree"
assert_outside_repo "$bin_directory"
assert_outside_repo "$scope_repository"
trap 'rm -rf "$temporary_directory" "$repository" "$push_repository" "$remote" "$worktree" "$bin_directory" "$scope_repository"' EXIT HUP INT TERM

# No test may read the real list through the default location.
export XDG_CONFIG_HOME="$temporary_directory/xdg"
# Nor through a `positronic.nameListFile` in the global or system Git config.
: > "$temporary_directory/gitconfig"
export GIT_CONFIG_GLOBAL="$temporary_directory/gitconfig" GIT_CONFIG_NOSYSTEM=1
mkdir -p "$XDG_CONFIG_HOME"

mkdir -p "$repository/scripts"
cp "$root/scripts/name-scan-utils.mjs" "$root/scripts/strip-name-hashes.mjs" "$root/scripts/pre-push-scope.mjs" "$root/scripts/live-timing-tests.js" "$root/scripts/require-node-version.mjs" "$repository/scripts/"
git -C "$repository" init -q
git -C "$repository" config user.name "Pre-push test"
git -C "$repository" config user.email "pre-push-test@example.invalid"
git -C "$repository" config commit.gpgsign false

# An empty value disables the remote route; the cases below that test it set their own.
export POSITRONIC_REMOTE_TEST=
marker="restricted-name-test-$$"
uppercase_marker=$(printf '%s' "$marker" | tr '[:lower:]' '[:upper:]')
hash_marker=hashmarker123
printf '%s\n%s\n' "$marker" "$hash_marker" > "$temporary_directory/name-list"
printf '%s\n' baseline > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -qm baseline
base_commit=$(git -C "$repository" rev-parse HEAD)

printf '%s\n' clean > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -qm clean-change
clean_commit=$(git -C "$repository" rev-parse HEAD)

cat > "$bin_directory/pnpm" <<'EOF'
#!/bin/sh
[ -r "${POSITRONIC_NAME_LIST_FILE:-/nonexistent}" ] || exit 1
[ -z "${PNPM_LOG:-}" ] || printf '%s\n' "$*" >> "$PNPM_LOG"
[ "$*" != "exec vitest list --config vitest.live.config.ts --changed origin/main --filesOnly" ] || {
  [ -z "${PNPM_LIVE_LIST:-}" ] || printf '%s\n' "$PNPM_LIVE_LIST"
}
[ "$*" != "${PNPM_FAIL:-}" ] || exit 1
exit 0
EOF
chmod +x "$bin_directory/pnpm"

run_hook() {
  local_commit=$1
  remote_commit=$2
  (
    cd "$repository"
    printf 'refs/heads/test %s refs/heads/test %s\n' "$local_commit" "$remote_commit" |
      PATH="$bin_directory:$PATH" \
      POSITRONIC_NAME_LIST_FILE="$temporary_directory/name-list" \
        "$root/.githooks/pre-push"
  )
}

if ! run_hook "$clean_commit" "$base_commit" > "$temporary_directory/clean-output" 2>&1; then
  cat "$temporary_directory/clean-output" >&2
  echo "pre-push test: clean commit was refused" >&2
  exit 1
fi

printf 'change includes %s\n' "$uppercase_marker" > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -qm listed-name-in-diff
diff_commit=$(git -C "$repository" rev-parse HEAD)
if run_hook "$diff_commit" "$clean_commit" > "$temporary_directory/diff-output" 2>&1; then
  echo "pre-push test: commit with a listed name in its diff passed" >&2
  exit 1
fi
grep -F "$diff_commit" "$temporary_directory/diff-output" >/dev/null
if grep -F "$marker" "$temporary_directory/diff-output" >/dev/null; then
  echo "pre-push test: refusal output exposed the listed name" >&2
  exit 1
fi
if grep -F "$uppercase_marker" "$temporary_directory/diff-output" >/dev/null; then
  echo "pre-push test: refusal output exposed the listed name" >&2
  exit 1
fi

# A restricted-name commit already reachable from origin/main is not new work
# for a push to a different branch, but a new restricted-name commit is refused.
git -C "$repository" update-ref refs/remotes/origin/main "$diff_commit"
git -C "$repository" reset -q --hard "$diff_commit"
printf '%s\n' clean > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -qm safe-follow-up-to-upstream
safe_followup_commit=$(git -C "$repository" rev-parse HEAD)
if ! run_hook "$safe_followup_commit" "$base_commit" > "$temporary_directory/upstream-output" 2>&1; then
  cat "$temporary_directory/upstream-output" >&2
  echo "pre-push test: a restricted-name commit already on origin/main was rescanned" >&2
  exit 1
fi

git -C "$repository" reset -q --hard "$diff_commit"
printf 'new change includes %s\n' "$marker" > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -qm new-listed-name-after-upstream
new_listed_commit=$(git -C "$repository" rev-parse HEAD)
if run_hook "$new_listed_commit" "$base_commit" > "$temporary_directory/new-listed-output" 2>&1; then
  echo "pre-push test: a new restricted-name commit passed after an upstream ancestor" >&2
  exit 1
fi
grep -F "$new_listed_commit" "$temporary_directory/new-listed-output" >/dev/null
if grep -F "$marker" "$temporary_directory/new-listed-output" >/dev/null; then
  echo "pre-push test: refusal output exposed the listed name" >&2
  exit 1
fi
git -C "$repository" reset -q --hard "$diff_commit"

printf '%s\n' clean > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -qm "message includes $uppercase_marker"
message_commit=$(git -C "$repository" rev-parse HEAD)
if run_hook "$message_commit" "$diff_commit" > "$temporary_directory/message-output" 2>&1; then
  echo "pre-push test: commit with a listed name in its message passed" >&2
  exit 1
fi
grep -F "$message_commit" "$temporary_directory/message-output" >/dev/null
if grep -F "$marker" "$temporary_directory/message-output" >/dev/null; then
  echo "pre-push test: refusal output exposed the listed name" >&2
  exit 1
fi
if grep -F "$uppercase_marker" "$temporary_directory/message-output" >/dev/null; then
  echo "pre-push test: refusal output exposed the listed name" >&2
  exit 1
fi

# A branch name is stored on GitHub, so a listed name in the pushed ref is refused.
# Deleting such a branch is allowed.
run_hook_ref() {
  (
    cd "$repository"
    printf '%s %s %s %s\n' "$1" "$2" "$3" "$4" |
      PATH="$bin_directory:$PATH" \
      POSITRONIC_NAME_LIST_FILE="$temporary_directory/name-list" \
        "$root/.githooks/pre-push"
  )
}
zero_sha=0000000000000000000000000000000000000000
if run_hook_ref refs/heads/test "$clean_commit" "refs/heads/feature/$uppercase_marker-cleanup" "$base_commit" > "$temporary_directory/branch-output" 2>&1; then
  echo "pre-push test: a branch name with a listed name passed" >&2
  exit 1
fi
grep -F "branch or tag name" "$temporary_directory/branch-output" >/dev/null
if grep -F -i "$marker" "$temporary_directory/branch-output" >/dev/null; then
  echo "pre-push test: refusal output exposed the listed name" >&2
  exit 1
fi
if run_hook_ref refs/heads/test "$clean_commit" "refs/tags/$marker" "$zero_sha" > "$temporary_directory/tag-output" 2>&1; then
  echo "pre-push test: a tag name with a listed name passed" >&2
  exit 1
fi
if ! run_hook_ref "(delete)" "$zero_sha" "refs/heads/feature/$marker" "$clean_commit" > "$temporary_directory/branch-delete-output" 2>&1; then
  cat "$temporary_directory/branch-delete-output" >&2
  echo "pre-push test: deleting a branch with a listed name was refused" >&2
  exit 1
fi

# A stand-in list in the environment must not switch off the list Git names or the default list.
stand_in_list="$temporary_directory/stand-in-list"
printf '%s\n' unrelated-stand-in > "$stand_in_list"
run_hook_with_lists() {
  (
    cd "$repository"
    printf 'refs/heads/test %s refs/heads/test %s\n' "$1" "$2" |
      PATH="$bin_directory:$PATH" \
      POSITRONIC_NAME_LIST_FILE="$stand_in_list" \
        "$root/.githooks/pre-push"
  )
}
git -C "$repository" config positronic.nameListFile "$temporary_directory/name-list"
if run_hook_with_lists "$message_commit" "$diff_commit" > "$temporary_directory/configured-output" 2>&1; then
  echo "pre-push test: a stand-in list in the environment hid a name from the configured list" >&2
  exit 1
fi
git -C "$repository" config --unset positronic.nameListFile
mkdir -p "$XDG_CONFIG_HOME/positronic"
cp "$temporary_directory/name-list" "$XDG_CONFIG_HOME/positronic/name-list.txt"
if run_hook_with_lists "$message_commit" "$diff_commit" > "$temporary_directory/default-output" 2>&1; then
  echo "pre-push test: a stand-in list in the environment hid a name from the default list" >&2
  exit 1
fi
rm -rf "$XDG_CONFIG_HOME/positronic"
# A `~` in the Git setting expands to the home directory, as in the other scanners.
git -C "$repository" config positronic.nameListFile '~/name-list'
if ! (HOME="$temporary_directory"; export HOME; run_hook_with_lists "$clean_commit" "$base_commit" > "$temporary_directory/tilde-output" 2>&1); then
  cat "$temporary_directory/tilde-output" >&2
  echo "pre-push test: a ~ path in positronic.nameListFile was not expanded" >&2
  exit 1
fi
if (HOME="$temporary_directory"; export HOME; run_hook_with_lists "$message_commit" "$diff_commit" > "$temporary_directory/tilde-output" 2>&1); then
  echo "pre-push test: a name in the list a ~ path names was not refused" >&2
  exit 1
fi
# A named list with no names fails even when another list has names.
: > "$temporary_directory/empty-list"
if (
  cd "$repository"
  printf 'refs/heads/test %s refs/heads/test %s\n' "$clean_commit" "$base_commit" |
    HOME="$temporary_directory" PATH="$bin_directory:$PATH" \
    POSITRONIC_NAME_LIST_FILE="$temporary_directory/empty-list" "$root/.githooks/pre-push"
) > "$temporary_directory/empty-output" 2>&1; then
  echo "pre-push test: an empty named list passed while another list had names" >&2
  exit 1
fi
grep -F 'has no names' "$temporary_directory/empty-output" >/dev/null
# A `~user` Git cannot expand is a list that cannot be read, not a reason to skip it.
git -C "$repository" config positronic.nameListFile '~no-such-user-for-name-scan/name-list'
if run_hook_with_lists "$clean_commit" "$base_commit" > "$temporary_directory/unexpanded-output" 2>&1; then
  echo "pre-push test: a Git setting that cannot be expanded was skipped" >&2
  exit 1
fi
grep -F 'cannot be read' "$temporary_directory/unexpanded-output" >/dev/null
if grep -F 'no-such-user-for-name-scan' "$temporary_directory/unexpanded-output" >/dev/null; then
  echo "pre-push test: the refusal repeated the raw Git setting" >&2
  exit 1
fi
git -C "$repository" config --unset positronic.nameListFile
# A lone CR separates entries, as in the Node and Python scanners.
printf '%s\r%s\r' unrelated-stand-in "$marker" > "$temporary_directory/cr-list"
if (
  cd "$repository"
  printf 'refs/heads/test %s refs/heads/test %s\n' "$message_commit" "$diff_commit" |
    PATH="$bin_directory:$PATH" \
    POSITRONIC_NAME_LIST_FILE="$temporary_directory/cr-list" "$root/.githooks/pre-push"
) > "$temporary_directory/cr-output" 2>&1; then
  echo "pre-push test: a name after a lone CR in the list was not refused" >&2
  exit 1
fi
# A byte order mark before the first entry does not hide it, as in the Node and Python scanners.
printf '\357\273\277%s\n' "$marker" > "$temporary_directory/bom-list"
if (
  cd "$repository"
  printf 'refs/heads/test %s refs/heads/test %s\n' "$message_commit" "$diff_commit" |
    PATH="$bin_directory:$PATH" \
    POSITRONIC_NAME_LIST_FILE="$temporary_directory/bom-list" "$root/.githooks/pre-push"
) > "$temporary_directory/bom-output" 2>&1; then
  echo "pre-push test: a name after a byte order mark in the list was not refused" >&2
  exit 1
fi
grep -F 'restricted' "$temporary_directory/bom-output" >/dev/null || {
  echo "pre-push test: a byte order mark list failed for a reason other than the name" >&2
  exit 1
}
# A literal \n separates entries, as in the Node and Python scanners.
printf '%s\\n%s\n' unrelated-stand-in "$marker" > "$temporary_directory/escaped-list"
if (
  cd "$repository"
  printf 'refs/heads/test %s refs/heads/test %s\n' "$message_commit" "$diff_commit" |
    PATH="$bin_directory:$PATH" \
    POSITRONIC_NAME_LIST_FILE="$temporary_directory/escaped-list" "$root/.githooks/pre-push"
) > "$temporary_directory/escaped-output" 2>&1; then
  echo "pre-push test: a name after a literal \\n in the list was not refused" >&2
  exit 1
fi
if (
  cd "$repository"
  printf 'refs/heads/test %s refs/heads/test %s\n' "$clean_commit" "$base_commit" |
    env -u POSITRONIC_NAME_LIST_FILE PATH="$bin_directory:$PATH" "$root/.githooks/pre-push"
) > "$temporary_directory/nolist-output" 2>&1; then
  echo "pre-push test: a push passed with no name list anywhere" >&2
  exit 1
fi

# A listed name in the path of an empty new file is refused (no added lines carry it).
git -C "$repository" reset -q --hard "$message_commit"
: > "$repository/empty-$marker.txt"
git -C "$repository" add "empty-$marker.txt"
git -C "$repository" commit -qm add-empty-listed-path
path_commit=$(git -C "$repository" rev-parse HEAD)
if run_hook "$path_commit" "$message_commit" > "$temporary_directory/path-output" 2>&1; then
  echo "pre-push test: an empty file with a listed name in its path passed" >&2
  exit 1
fi
git -C "$repository" reset -q --hard "$message_commit"

# A NUL byte elsewhere in a commit must not hide a listed name in an added line.
git -C "$repository" reset -q --hard "$message_commit"
printf 'text with %s\n' "$marker" > "$repository/leak.txt"
printf '\000' > "$repository/nul.bin"
git -C "$repository" add leak.txt nul.bin
git -C "$repository" commit -qm add-name-beside-nul
nul_commit=$(git -C "$repository" rev-parse HEAD)
if run_hook "$nul_commit" "$message_commit" > "$temporary_directory/nul-output" 2>&1; then
  echo "pre-push test: a listed name beside a NUL byte passed" >&2
  exit 1
fi
git -C "$repository" reset -q --hard "$message_commit"

# A listed name with non-ASCII letters in a path is refused (no quoting escape).
nonascii_name=$(printf 'caf\303\251')
printf '%s\n' "$nonascii_name" >> "$temporary_directory/name-list"
: > "$repository/$nonascii_name.txt"
git -C "$repository" add "$nonascii_name.txt"
git -C "$repository" commit -qm add-nonascii-path
nonascii_commit=$(git -C "$repository" rev-parse HEAD)
if run_hook "$nonascii_commit" "$message_commit" > "$temporary_directory/nonascii-output" 2>&1; then
  echo "pre-push test: a non-ASCII listed name in a path passed" >&2
  exit 1
fi
git -C "$repository" reset -q --hard "$message_commit"
sed -i.bak '/^caf/d' "$temporary_directory/name-list" && rm -f "$temporary_directory/name-list.bak"

# A commit that deletes a listed name passes: only added lines and the message are scanned.
# The listed line is already on the remote tip (diff_commit), so the range holds only the removal.
git -C "$repository" checkout -q "$diff_commit" -- file.txt
git -C "$repository" reset -q --hard "$diff_commit"
printf '%s\n' clean > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -qm remove-listed-line
removal_commit=$(git -C "$repository" rev-parse HEAD)
if ! run_hook "$removal_commit" "$diff_commit" > "$temporary_directory/removal-output" 2>&1; then
  cat "$temporary_directory/removal-output" >&2
  echo "pre-push test: a commit that only deletes a listed name was refused" >&2
  exit 1
fi
git -C "$repository" reset -q --hard "$message_commit"

# New-branch pushes scan only commits not already reachable from a remote ref.
git -C "$repository" update-ref refs/remotes/origin/main "$message_commit"
printf '%s\n' clean-new-branch-tip > "$repository/file.txt"
git -C "$repository" add file.txt
git -C "$repository" commit -qm clean-new-branch-tip
new_branch_commit=$(git -C "$repository" rev-parse HEAD)
null_sha=0000000000000000000000000000000000000000
if ! run_hook "$new_branch_commit" "$null_sha" > "$temporary_directory/new-history-output" 2>&1; then
  cat "$temporary_directory/new-history-output" >&2
  echo "pre-push test: a new branch was refused for a listed name already reachable from origin/main" >&2
  exit 1
fi

# Hash payloads are stripped before checking, matching scripts/check-names.mjs.
printf 'integrity = "sha512-%s+/=AAAA"\n' "$hash_marker" > "$repository/lockfile.txt"
git -C "$repository" add lockfile.txt
git -C "$repository" commit -qm lockfile-integrity
hash_commit=$(git -C "$repository" rev-parse HEAD)
if ! run_hook "$hash_commit" "$new_branch_commit" > "$temporary_directory/hash-output" 2>&1; then
  cat "$temporary_directory/hash-output" >&2
  echo "pre-push test: a listed name inside a sha512 integrity hash was refused" >&2
  exit 1
fi

# The hook scopes the check to the branch: changed files run static analysis and `vitest related`.
# A change the import graph cannot see is noted and left to hosted Check; only an unknown scope
# (no origin/main, a pushed commit that is not HEAD, a failing scope script) runs the full `pnpm check`.
pnpm_log="$temporary_directory/pnpm.log"
mkdir -p "$scope_repository/scripts" "$scope_repository/packages/a/src" "$scope_repository/packages/a/test" "$scope_repository/docs" "$scope_repository/apps/daemon/test"
cp "$root/scripts/name-scan-utils.mjs" "$root/scripts/strip-name-hashes.mjs" "$root/scripts/pre-push-scope.mjs" "$root/scripts/live-timing-tests.js" "$root/scripts/require-node-version.mjs" "$scope_repository/scripts/"
git -C "$scope_repository" init -q
git -C "$scope_repository" config user.name "Pre-push test"
git -C "$scope_repository" config user.email "pre-push-test@example.invalid"
git -C "$scope_repository" config commit.gpgsign false
printf 'export const a = 1\n' > "$scope_repository/packages/a/src/a.ts"
printf "import './../src/a.js'\n" > "$scope_repository/packages/a/test/a.test.ts"
printf '{}\n' > "$scope_repository/package.json"
printf 'note\n' > "$scope_repository/docs/note.md"
printf 'it("live timing", () => {})\n' > "$scope_repository/apps/daemon/test/boot.test.ts"
git -C "$scope_repository" add -A
git -C "$scope_repository" commit -qm scope-base
scope_base=$(git -C "$scope_repository" rev-parse HEAD)
git -C "$scope_repository" update-ref refs/remotes/origin/main "$scope_base"

run_scoped() {
  : > "$pnpm_log"
  scope_head=$(git -C "$scope_repository" rev-parse HEAD)
  (
    cd "$scope_repository"
    printf 'refs/heads/topic %s %s %s\n' "$scope_head" "${SCOPE_REMOTE_REF:-refs/heads/topic}" "$null_sha" |
      PATH="$bin_directory:$PATH" \
      PNPM_LOG="$pnpm_log" \
      PNPM_FAIL="${PNPM_FAIL:-}" \
      PNPM_LIVE_LIST="${PNPM_LIVE_LIST:-}" \
      POSITRONIC_PRE_PUSH_FULL="${POSITRONIC_PRE_PUSH_FULL:-}" \
      POSITRONIC_NAME_LIST_FILE="$temporary_directory/name-list" \
        "$root/.githooks/pre-push"
  ) > "$temporary_directory/scope-output" 2>&1 || {
    cat "$temporary_directory/scope-output" >&2
    echo "pre-push test: $1 was refused" >&2
    exit 1
  }
}
logged() { grep -Fx -- "$1" "$pnpm_log" > /dev/null; }
scope_commit() {
  git -C "$scope_repository" reset -q --hard "$scope_base"
  "$@"
  git -C "$scope_repository" add -A
  git -C "$scope_repository" commit -qm scope-change
}

scope_commit sh -c 'printf "export const a = 2\n" > "$1/packages/a/src/a.ts"' sh "$scope_repository"
run_scoped "a one-file package change"
logged "check:static" || { echo "pre-push test: a package change skipped static analysis" >&2; exit 1; }
logged "exec vitest related --run packages/a/src/a.ts" || { echo "pre-push test: a package change did not run its related tests" >&2; exit 1; }
if logged "check"; then echo "pre-push test: a package change ran the full check" >&2; exit 1; fi
if grep -F "exec vitest run --config vitest.live.config.ts" "$pnpm_log" > /dev/null; then echo "pre-push test: an unrelated live suite ran for a package change" >&2; exit 1; fi

scope_commit sh -c 'printf "it(\"live timing changed\", () => {})\n" > "$1/apps/daemon/test/boot.test.ts"' sh "$scope_repository"
run_scoped "a live timing suite change"
logged "exec vitest run --config vitest.live.config.ts apps/daemon/test/boot.test.ts" || { echo "pre-push test: a live timing suite did not run serially through Vitest's related graph" >&2; exit 1; }
if grep -F "exec vitest related --run" "$pnpm_log" | grep -F "apps/daemon/test/boot.test.ts" > /dev/null; then echo "pre-push test: a live timing suite was also passed to parallel Vitest" >&2; exit 1; fi

# A changed source can reach a live test through Vitest's import graph; run only the listed file.
scope_commit sh -c 'printf "export const a = 3\n" > "$1/packages/a/src/a.ts"' sh "$scope_repository"
PNPM_LIVE_LIST=apps/daemon/test/boot.test.ts run_scoped "a source change related to a live timing suite"
logged "exec vitest run --config vitest.live.config.ts apps/daemon/test/boot.test.ts" || { echo "pre-push test: a source-related live suite was not run" >&2; exit 1; }

# A push to main runs the full check: Check runs only on pull requests, and nothing protects main.
scope_commit sh -c 'printf "export const a = 2\n" > "$1/packages/a/src/a.ts"' sh "$scope_repository"
SCOPE_REMOTE_REF=refs/heads/main run_scoped "a package change pushed to main"
logged "check" || { echo "pre-push test: a push to main did not run the full check" >&2; exit 1; }
if grep -E "exec vitest (related --run|run --config)" "$pnpm_log" > /dev/null; then echo "pre-push test: a push to main ran only related tests" >&2; exit 1; fi
grep -F "pre-push: full check (a push to main)" "$temporary_directory/scope-output" > /dev/null || {
  echo "pre-push test: a push to main did not say why it ran the full check" >&2; exit 1; }
SCOPE_REMOTE_REF=refs/heads/main-notes run_scoped "a package change pushed to a branch that starts with main"
if logged "check"; then echo "pre-push test: a branch named like main ran the full check" >&2; exit 1; fi

scope_commit sh -c 'printf "{\"private\": true}\n" > "$1/package.json"' sh "$scope_repository"
run_scoped "a package.json change"
logged "check:static" || { echo "pre-push test: a package.json change skipped static analysis" >&2; exit 1; }
if logged "check"; then echo "pre-push test: a package.json change ran the full check" >&2; exit 1; fi
if grep -E "exec vitest (related --run|run --config)" "$pnpm_log" > /dev/null; then echo "pre-push test: a package.json change ran a test suite" >&2; exit 1; fi
grep -F "package.json changed: no import reaches all of it, so hosted Check's full suite covers it" "$temporary_directory/scope-output" > /dev/null || {
  echo "pre-push test: a package.json change did not say hosted Check covers it" >&2; exit 1; }

scope_commit sh -c 'printf "more\n" >> "$1/docs/note.md"' sh "$scope_repository"
run_scoped "a docs-only change"
logged "check:static" || { echo "pre-push test: a docs change skipped static analysis" >&2; exit 1; }
if grep -E "exec vitest (related --run|run --config)" "$pnpm_log" > /dev/null; then echo "pre-push test: a docs change ran a test suite" >&2; exit 1; fi
if grep -F "exec vitest run --config vitest.live.config.ts" "$pnpm_log" > /dev/null; then echo "pre-push test: a docs change ran live suites" >&2; exit 1; fi

# Explicit opt-in preserves a simple way to run every check on a feature branch.
scope_commit sh -c 'printf "export const a = 7\\n" > "$1/packages/a/src/a.ts"' sh "$scope_repository"
POSITRONIC_PRE_PUSH_FULL=1 run_scoped "an explicitly requested full check"
logged "check" || { echo "pre-push test: POSITRONIC_PRE_PUSH_FULL=1 did not run the full check" >&2; exit 1; }
if grep -F "vitest related" "$pnpm_log" > /dev/null; then echo "pre-push test: the explicit full check also ran related tests" >&2; exit 1; fi
grep -F "pre-push: full check (requested by POSITRONIC_PRE_PUSH_FULL=1)" "$temporary_directory/scope-output" > /dev/null || {
  echo "pre-push test: the explicit full check did not say why it ran" >&2; exit 1; }

scope_commit sh -c 'printf "export const a = 3\n" > "$1/packages/a/src/a.ts"' sh "$scope_repository"
git -C "$scope_repository" update-ref -d refs/remotes/origin/main
run_scoped "a push with no origin/main"
logged "check" || { echo "pre-push test: a push with no origin/main did not run the full check" >&2; exit 1; }
git -C "$scope_repository" update-ref refs/remotes/origin/main "$scope_base"

# A failing stage stops the push; the output never names the changed file.
scope_commit sh -c 'printf "export const a = 4\n" > "$1/packages/a/src/a.ts"' sh "$scope_repository"
for failing in "check:static" "exec vitest related --run packages/a/src/a.ts"; do
  if (PNPM_FAIL="$failing" run_scoped "a failing stage") 2> /dev/null; then
    echo "pre-push test: a failing '$failing' did not stop the push" >&2
    exit 1
  fi
done

# A scope script that fails and a pushed commit that is not HEAD run the full check; a deleted source file does not.
mv "$scope_repository/scripts/pre-push-scope.mjs" "$scope_repository/scripts/pre-push-scope.mjs.off"
run_scoped "a push with a missing scope script"
logged "check" || { echo "pre-push test: a missing scope script did not run the full check" >&2; exit 1; }
mv "$scope_repository/scripts/pre-push-scope.mjs.off" "$scope_repository/scripts/pre-push-scope.mjs"

scope_commit git -C "$scope_repository" rm -q packages/a/src/a.ts
run_scoped "a deleted source file"
logged "check:static" || { echo "pre-push test: a deleted source file skipped static analysis" >&2; exit 1; }
if logged "check"; then echo "pre-push test: a deleted source file ran the full check" >&2; exit 1; fi

scope_commit sh -c 'printf "export const a = 5\n" > "$1/packages/a/src/a.ts"' sh "$scope_repository"
: > "$pnpm_log"
(
  cd "$scope_repository"
  printf 'refs/heads/topic %s refs/heads/topic %s\n' "$scope_base" "$null_sha" |
    PATH="$bin_directory:$PATH" PNPM_LOG="$pnpm_log" POSITRONIC_NAME_LIST_FILE="$temporary_directory/name-list" "$root/.githooks/pre-push"
) > "$temporary_directory/scope-output" 2>&1
logged "check" || { echo "pre-push test: a pushed commit that is not HEAD did not run the full check" >&2; exit 1; }

# Several changed files reach Vitest through one invocation each.
scope_commit sh -c 'printf "export const a = 6\n" > "$1/packages/a/src/a.ts"; printf "export const b = 1\n" > "$1/packages/a/src/b.ts"' sh "$scope_repository"
run_scoped "a two-file package change"
grep -E "^exec vitest related --run .*packages/a/src/a.ts" "$pnpm_log" | grep -F "packages/a/src/b.ts" > /dev/null || { echo "pre-push test: two changed files did not reach one Vitest run" >&2; exit 1; }

# With a remote test script configured, full suites run there instead; a Mac that cannot be reached runs here.
remote_stub="$temporary_directory/remote_test.py"
remote_log="$temporary_directory/remote.log"
cat > "$remote_stub" <<'STUB'
import os, sys
with open(os.environ["REMOTE_LOG"], "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\n")
sys.exit(int(os.environ.get("REMOTE_EXIT", "0")))
STUB
remote_scoped() {
  : > "$remote_log"
  ( export POSITRONIC_REMOTE_TEST="$remote_stub" REMOTE_LOG="$remote_log" REMOTE_EXIT="$1"; run_scoped "$2" )
}
remote_logged() { grep -Fx -- "$1" "$remote_log" > /dev/null; }

scope_commit sh -c 'printf "export const a = 7\n" > "$1/packages/a/src/a.ts"' sh "$scope_repository"
remote_scoped 0 "a package change with a remote test script"
remote_logged "-- pnpm exec vitest related --run packages/a/src/a.ts" || { echo "pre-push test: related tests did not go to the remote host" >&2; exit 1; }
if grep -E "exec vitest (related --run|run --config)" "$pnpm_log" > /dev/null; then echo "pre-push test: related tests also ran here" >&2; exit 1; fi
logged "check:static" || { echo "pre-push test: static analysis did not stay local" >&2; exit 1; }

if (remote_scoped 1 "a failing remote run") 2> /dev/null; then echo "pre-push test: a failing remote run did not stop the push" >&2; exit 1; fi

if (remote_scoped 2 "a remote run exiting 2") 2> /dev/null; then echo "pre-push test: remote exit 2 incorrectly fell back to a passing local run" >&2; exit 1; fi
if grep -E "exec vitest (related --run|run --config)" "$pnpm_log" > /dev/null; then echo "pre-push test: remote exit 2 ran local tests" >&2; exit 1; fi

remote_scoped 70 "an unreachable remote host"
remote_logged "-- pnpm exec vitest related --run packages/a/src/a.ts" || { echo "pre-push test: the unreachable Mac was never tried" >&2; exit 1; }
logged "exec vitest related --run packages/a/src/a.ts" || { echo "pre-push test: an unreachable remote host did not fall back to local tests" >&2; exit 1; }

scope_commit sh -c 'printf "{\"private\": true, \"n\": 1}\n" > "$1/package.json"' sh "$scope_repository"
remote_scoped 0 "a package.json change with a remote test script"
if [ -s "$remote_log" ]; then echo "pre-push test: a package.json change sent a run to the remote host" >&2; exit 1; fi

# The serial live suites take longer than remote_test.py's default 1800 s on the remote host.
scope_commit sh -c 'printf "it(\"live timing changed again\", () => {})\n" > "$1/apps/daemon/test/boot.test.ts"' sh "$scope_repository"
remote_scoped 0 "a live timing suite change with a remote test script"
remote_logged "--timeout 5400 -- pnpm exec vitest run --config vitest.live.config.ts apps/daemon/test/boot.test.ts" || { echo "pre-push test: the related live suite went to the remote host without the long timeout" >&2; exit 1; }

# An unknown scope (here, no origin/main) sends the full check to the remote host and keeps names local.
git -C "$scope_repository" update-ref -d refs/remotes/origin/main
remote_scoped 0 "a push with no origin/main and a remote test script"
remote_logged "--timeout 5400 -- pnpm run check:remote" || { echo "pre-push test: the full check did not go to the remote host" >&2; exit 1; }
logged "check:names" || { echo "pre-push test: the name scan did not stay local" >&2; exit 1; }
if logged "check"; then echo "pre-push test: the full check also ran here" >&2; exit 1; fi

git -C "$scope_repository" update-ref refs/remotes/origin/main "$scope_base"
( SCOPE_REMOTE_REF=refs/heads/main remote_scoped 0 "a push to main with a remote test script" )
remote_logged "--timeout 5400 -- pnpm run check:remote" || { echo "pre-push test: a push to main did not send the full check to the remote host" >&2; exit 1; }
logged "check:names" || { echo "pre-push test: a push to main sent the name scan away" >&2; exit 1; }
git -C "$scope_repository" update-ref -d refs/remotes/origin/main

if (remote_scoped 2 "a full remote check exiting 2") 2> /dev/null; then echo "pre-push test: full remote exit 2 incorrectly fell back to a passing local check" >&2; exit 1; fi
if logged "check"; then echo "pre-push test: full remote exit 2 ran local check" >&2; exit 1; fi
git -C "$scope_repository" update-ref refs/remotes/origin/main "$scope_base"

# Exercise Git's actual pre-push input for a new branch and a branch deletion.
git -C "$remote" init --bare -q
git -C "$push_repository" init -q
git -C "$push_repository" config user.name "Pre-push test"
git -C "$push_repository" config user.email "pre-push-test@example.invalid"
git -C "$push_repository" config commit.gpgsign false
mkdir -p "$push_repository/.githooks" "$push_repository/scripts"
cp "$root/.githooks/pre-push" "$push_repository/.githooks/pre-push"
cp "$root/scripts/name-scan-utils.mjs" "$root/scripts/strip-name-hashes.mjs" "$root/scripts/pre-push-scope.mjs" "$root/scripts/live-timing-tests.js" "$root/scripts/require-node-version.mjs" "$push_repository/scripts/"
chmod +x "$push_repository/.githooks/pre-push"
git -C "$push_repository" config core.hooksPath .githooks
git -C "$push_repository" config positronic.nameListFile "$temporary_directory/name-list"
printf '%s\n' clean > "$push_repository/file.txt"
git -C "$push_repository" add file.txt .githooks/pre-push scripts/name-scan-utils.mjs scripts/strip-name-hashes.mjs scripts/pre-push-scope.mjs scripts/require-node-version.mjs
git -C "$push_repository" commit -qm clean
git -C "$push_repository" worktree add -q -b hook-worktree "$worktree"
if ! (
  cd "$worktree"
  unset POSITRONIC_NAME_LIST_FILE
  PATH="$bin_directory:$PATH" git -C "$worktree" push "$remote" HEAD:refs/heads/new-branch
) > "$temporary_directory/new-branch-output" 2>&1; then
  cat "$temporary_directory/new-branch-output" >&2
  echo "pre-push test: creating a remote branch was refused" >&2
  exit 1
fi
if ! (
  cd "$worktree"
  unset POSITRONIC_NAME_LIST_FILE
  PATH="$bin_directory:$PATH" git -C "$worktree" push "$remote" :refs/heads/new-branch
) > "$temporary_directory/delete-output" 2>&1; then
  cat "$temporary_directory/delete-output" >&2
  echo "pre-push test: deleting a remote branch was refused" >&2
  exit 1
fi

echo "pre-push test passed: clean range accepted; published remote history skipped; new listed diff and messages refused; remote history skipped for new branches; integrity hashes ignored; changed-only scope runs related tests and leaves unseen changes to hosted Check; new branch created and deleted through Git."
