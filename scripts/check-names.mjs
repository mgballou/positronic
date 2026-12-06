import { readlink, readdir, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { hasName, loadNames, selfHostedListProblem, withoutHashes } from "./name-scan-utils.mjs";

// Modes (names are never printed, only where they were found):
//   (none)               scan the files Git lists in this checkout
//   --branch <name>      scan a branch name (repeatable)
//   --commits <range>    scan each commit's message, changed paths and added lines
//   --event <file>       scan a GitHub pull request event: title, body, branch names
//                        and the commits between its base and head
const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const problem = selfHostedListProblem();
if (problem) fail(problem);
const loaded = loadNames();
if (loaded.error) fail(loaded.error);
const names = loaded.names;
const hasRestrictedName = (value) => hasName(names, value);

function fail(message) {
  console.error("Name scan failed: " + message);
  process.exit(1);
}

const options = parseArguments(process.argv.slice(2));
let violations = 0;

function parseArguments(args) {
  const parsed = { branches: [], ranges: [], event: undefined };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) fail("missing a value after " + flag + ".");
    index += 1;
    if (flag === "--branch") parsed.branches.push(value);
    else if (flag === "--commits") parsed.ranges.push(value);
    else if (flag === "--event") parsed.event = value;
    else fail("unknown argument " + flag + ".");
  }
  return parsed;
}

function finish() {
  if (violations > 0) {
    console.error("Name scan failed: found " + violations + " restricted-name occurrence(s).");
    process.exit(1);
  }
  console.log("Name scan passed.");
}

function checkText(value, where, label = "") {
  if (typeof value !== "string" || value === "") return;
  if (hasRestrictedName(withoutHashes(value))) {
    violations += 1;
    console.error("Restricted name in " + where + (label ? ": " + label : ""));
  }
}

async function git(args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 200 * 1024 * 1024,
  });
  return stdout;
}

async function scanEvent(file) {
  let event;
  try {
    event = JSON.parse(await readFile(file, "utf8"));
  } catch {
    fail("the GitHub event payload cannot be read.");
  }
  const pull = event.pull_request;
  if (!pull) fail("the GitHub event payload has no pull request.");
  checkText(pull.title, "pull request title");
  checkText(pull.body, "pull request body");
  checkText(pull.head?.ref, "pull request head branch name");
  checkText(pull.base?.ref, "pull request base branch name");
  const base = pull.base?.sha;
  const head = pull.head?.sha;
  if (!base || !head) fail("the pull request event has no base and head commits.");
  await scanCommits(base + ".." + head);
}

async function scanCommits(range) {
  let commits;
  try {
    commits = (await git(["rev-list", range])).split("\n").filter(Boolean);
  } catch {
    // Fail closed: a range Git cannot walk (a shallow checkout, say) is not a clean range.
    fail("Git cannot list the commits in the range; fetch full history.");
  }
  for (const commit of commits) {
    const label = commit.slice(0, 12);
    checkText(await git(["show", "-s", "--format=%B", commit]), "commit message", label);
    const paths = await git(["-c", "core.quotepath=false", "show", "--format=", "--name-only", "--diff-filter=d", "--no-renames", commit]);
    checkText(paths, "commit path", label);
    const diff = await git([
      "-c", "core.quotepath=false", "show", "--format=", "--unified=0", "--text", "--no-color",
      "--no-textconv", "--no-ext-diff", "--no-renames", commit,
    ]);
    const added = diff.split("\n").filter((line) => line.startsWith("+")).join("\n");
    checkText(added, "commit added lines", label);
  }
}

let includedPaths = new Set();
let includedDirectories = new Set();

async function scanTree() {
  const { stdout: gitPaths } = await execFileAsync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
  );
  includedPaths = new Set(gitPaths.split("\0").filter(Boolean));
  if (!includedPaths.has("scripts/check-names.mjs")) {
    console.error("Name scan failed: Git did not list the name-scan entrypoint.");
    process.exit(1);
  }
  const { stdout: trackedGitPaths } = await execFileAsync(
    "git",
    ["ls-files", "--cached", "-z"],
    { cwd: root, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
  );
  // Fail closed if the combined cache and untracked listing omits any tracked path.
  for (const trackedPath of trackedGitPaths.split("\0").filter(Boolean)) {
    if (!includedPaths.has(trackedPath)) {
      console.error("Name scan failed: Git omitted a tracked path from its scan list.");
      process.exit(1);
    }
  }
  includedDirectories = new Set();
  for (const filePath of includedPaths) {
    let directory = path.posix.dirname(filePath);
    while (directory !== ".") {
      includedDirectories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }

  await scanDirectory(root, "");
}

async function scanDirectory(directory, relativeDirectory) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const relativePath = path.join(relativeDirectory, entry.name);
    if (shouldSkip(entry, relativePath)) continue;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await scanDirectory(absolutePath, relativePath);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      await scanFile(absolutePath, relativePath, entry.isSymbolicLink());
    }
  }
}

// In a linked worktree `.git` is a file holding the absolute path of the main
// checkout, so it is skipped whether it is a file or a directory.
function shouldSkip(entry, relativePath) {
  if (entry.name === ".git") return true;
  const gitPath = relativePath.split(path.sep).join("/");
  return entry.isDirectory()
    ? !includedDirectories.has(gitPath)
    : !includedPaths.has(gitPath);
}

async function scanFile(absolutePath, relativePath, isSymbolicLink) {
  if (hasRestrictedName(relativePath)) {
    report(relativePath, "path");
    return;
  }
  const contents = isSymbolicLink
    ? Buffer.from(await readlink(absolutePath))
    : await readFile(absolutePath);
  if (contents.includes(0)) return;
  if (hasRestrictedName(withoutHashes(contents.toString("utf8")))) report(relativePath, "contents");
}

// The path is printed and the name is not, so the log never holds the list. A name
// inside the path itself is replaced.
function report(relativePath, where) {
  violations += 1;
  console.error("Restricted name in " + where + ": " + redact(relativePath));
}

function redact(value) {
  // Mark every character any name covers, then print each covered run once, so a
  // short, nested or overlapping name cannot leave part of another in the output.
  const lowered = value.toLocaleLowerCase();
  if (lowered.length !== value.length) {
    return hasRestrictedName(value) ? "[listed name]" : value;
  }
  const covered = new Array(value.length).fill(false);
  for (const name of names) {
    for (let at = lowered.indexOf(name); at !== -1; at = lowered.indexOf(name, at + 1)) {
      covered.fill(true, at, at + name.length);
    }
  }
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    if (!covered[index]) output += value[index];
    else if (index === 0 || !covered[index - 1]) output += "[listed name]";
  }
  return output;
}

// Run last so every module-level binding above is initialized.
// Say which lists the scan read, so a CI log shows the real list was used. The path goes
// through the redactor and the names never print.
for (const list of loaded.read) {
  console.log("Name list read: " + list.from + " " + redact(list.path) + " (" + list.count + " names)");
}
if (options.branches.length + options.ranges.length + (options.event ? 1 : 0) > 0) {
  for (const branch of options.branches) checkText(branch, "branch name");
  for (const range of options.ranges) await scanCommits(range);
  if (options.event) await scanEvent(options.event);
  finish();
} else {
  await scanTree();
  finish();
}
