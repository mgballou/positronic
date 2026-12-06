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
