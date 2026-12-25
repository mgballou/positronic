# Repository name guard

The name guard scans this repository for restricted names. Set
`POSITRONIC_NAME_LIST_FILE` to a readable file outside the repository containing
one name per line, then run it from the repository root:

```sh
POSITRONIC_NAME_LIST_FILE=/path/to/name-list.txt node scripts/check-names.mjs
```

Names are trimmed and compared without regard to case. The guard checks both
file paths and text file contents. It skips `.git`, `node_modules`, `coverage`,
and `dist` directories, ignores binary files, and omits integrity hashes from
content checks. The name list itself stays outside the scan.

On success it prints:

```text
Name scan passed.
```

On a match, the guard reports the location without printing the restricted
name, then exits unsuccessfully. For example:

```text
Restricted name in path: path/to/file
Name scan failed: found 1 restricted-name occurrence(s).
```

It also exits unsuccessfully with a `Name scan failed:` message if the
environment variable is unset, the list cannot be read, or the list is empty.

## Failure modes

Run `pnpm exec vitest run guard/index.test.ts` from the repository root for
the inventory and counts. The default Vitest suite in `pnpm check` runs the
same check before release. Both commands run the listed level-1 guards.
For level 2, the inventory checks references and declarations. Run the
referenced level-2 tests to exercise their behavior.

Each entry in [index.json](index.json) has an ID, level, short name and one of
the following forms of evidence.

- **Proved** means `tests` lists repository-relative test files with a guard
  for the failure. Each listed level-1 file must pass at least one test whose
  title or enclosing suite title starts with the ID. See [level-1.md](level-1.md)
  for coverage limits, including parts of a mode that still need tests.
- **Excused** means a level-2 `reason` starts with `Checked by ` and names
  another check, `Unbuilt: ` and names the missing feature, or
  `Unreachable: ` and explains why a test cannot reach it.
- **Open** means `"reason": "open"`. This records a level-2 gap without
  blocking a release.

When adding a mode, update the independent ID ranges and level-1 list in
[index.test.ts](index.test.ts). Before listing a test, read its assertions
and verify that breaking the rule would make it fail.
