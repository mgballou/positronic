# Name scan

No name on the restricted list may reach GitHub: not in a file, a commit message, a branch
name, or a pull request title or body. The list lives outside the repository
(`~/.config/positronic/name-list.txt`, mode 600). Never print, copy into the repository,
or commit it. Tests use a stand-in name.

## What reads the list

Every scan reads **all** of these that exist, so a stand-in in one place cannot hide a name:

1. `POSITRONIC_NAME_LIST_FILE`
2. `git config positronic.nameListFile`
3. `${XDG_CONFIG_HOME:-$HOME/.config}/positronic/name-list.txt`

The first two must be readable when set, and must hold at least one name. The third counts
when it exists. A scan fails when it finds no list, when a list the variable or Git names is
empty, or when every list is empty. A `~` in the Git setting expands to the home directory.

| Scan | Where it runs | What it checks |
| --- | --- | --- |
| `.githooks/commit-msg` | each local commit | the message. With no list configured it warns and allows; pre-push still refuses. |
| `.githooks/pre-push` | each push | for each new commit: message, changed paths, added lines. Also the pushed branch or tag name. Deleting a branch skips it. |
| `scripts/check-names.mjs` | `pnpm check`, `pnpm check:static` | every file path and content Git lists. |
| `scripts/check-names.mjs --event` | CI workflow `Check names` | pull request title, body, head and base branch names, and every commit from base to head. Runs on a ready pull request, docs-only ones too: when it opens ready, on each push, on a reopen, and when a draft is marked ready. A title or body edit does not rerun it, so scan a body before you post it. |

Output names where a hit sits and never repeats the name. A name inside a path shows as
`[listed name]`.

## CI

A self-hosted runner reads the real list from its own `.env`:

```sh
POSITRONIC_NAME_LIST_FILE=/path/to/name-list.txt   # absolute, outside the runner's _work directory
```

On a self-hosted runner (`RUNNER_ENVIRONMENT=self-hosted`) the scan **fails** when that variable
is missing, or points inside the job's workspace or temp directory (where a step could have
written a stand-in). It never falls back. The check looks only at those two directories;
it catches a mistake, and cannot stop a pull request that edits the scanner or the workflow. This repository's workflows run on GitHub-hosted runners only, and each job writes the list
from the `POSITRONIC_NAME_LIST_CONTENT` secret into the runner's temp folder.

## Not covered

- A push with `git push --no-verify` skips pre-push. CI scans the pull request's commits and
  `Check names` fails, but the repository's plan allows no required checks, so only the
  reviewer's rule (merge on green CI) stops the merge. A pushed branch with no pull request
  stays on GitHub.
- History already on GitHub is not rewritten here. It is cleaned once, before Positronic goes public.
- A change to the scan scripts in a pull request runs in that pull request's own CI.
