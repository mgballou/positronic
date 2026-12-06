import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Lockfile integrity hashes are base64, and a short name turns up inside them by chance.
export function withoutHashes(text) {
  return text.replace(/\bsha(?:1|256|384|512)-[A-Za-z0-9+/]+=*/gu, "");
}

// Accept real line endings and a literal `\\n` left by an incorrectly escaped
// printf format, so the final entry cannot disappear into a name.
export function parseNames(text) {
  return text
    .split(/\\n|\r\n?|\n/u)
    .map((name) => name.trim().toLocaleLowerCase())
    .filter(Boolean);
}

export function hasName(names, value) {
  const normalized = value.toLocaleLowerCase();
  return names.some((name) => normalized.includes(name));
}

/**
 * Every list a scan must read, as { path, required, from } entries; `from` says which
 * setting named it.
 *
 * An agent that sets POSITRONIC_NAME_LIST_FILE to a stand-in must not switch the
 * real list off, so the environment variable adds to the list Git names
 * (`positronic.nameListFile`) and the default location instead of replacing them.
 * The variable and the Git setting must be readable when set. The default
 * location counts only when it exists.
 */
export function nameListSources({ env = process.env, cwd = process.cwd() } = {}) {
  const sources = [];
  const add = (file, required, from) => {
    if (!file) return;
    const resolved = path.resolve(cwd, file);
    const known = sources.find((source) => source.path === resolved);
    if (known) known.required ||= required;
    else sources.push({ path: resolved, required, from });
  };
  add(env.POSITRONIC_NAME_LIST_FILE, true, "POSITRONIC_NAME_LIST_FILE");
  const configured = gitConfigNameList(cwd);
  if (configured === UNREADABLE) {
    sources.push({ path: undefined, required: true, from: "git config positronic.nameListFile" });
  } else {
    add(configured, true, "git config positronic.nameListFile");
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
  add(path.join(configHome, "positronic", "name-list.txt"), false, "default location");
  return sources;
}

const UNREADABLE = Symbol("unreadable");

// Exit 1 means the setting is absent. Any other exit (a `~user` Git cannot expand) is a
// configured list that cannot be read, so the scan fails instead of skipping it.
function gitConfigNameList(cwd) {
  try {
    const value = execFileSync("git", ["config", "--type=path", "--get", "positronic.nameListFile"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return value || undefined;
  } catch (error) {
    const status = /** @type {{ status?: number | null }} */ (error).status;
    return typeof status === "number" && status !== 1 ? UNREADABLE : undefined;
  }
}

/**
 * Reads every list. Returns { names, read } or { error } with a message that holds no
 * name. `read` lists each file read as { from, path, count } so a log can show which
 * list a scan used; print its path only through a redactor.
 */
export function loadNames(options) {
  const names = new Set();
  const read = [];
  let readAny = false;
  for (const source of nameListSources(options)) {
    let text;
    try {
      if (source.path === undefined) throw new Error("unreadable");
      text = readFileSync(source.path, "utf8");
    } catch {
      if (source.required) return { error: "the configured name-list file cannot be read." };
      continue;
    }
    readAny = true;
    const listed = parseNames(text);
    // A list that was named and holds nothing is a mistake, not a reason to rely on the others.
    if (listed.length === 0 && source.required) {
      return { error: "the configured name-list file has no names." };
    }
    for (const name of listed) names.add(name);
    read.push({ from: source.from, path: source.path, count: new Set(listed).size });
  }
  if (!readAny) {
    return { error: "set POSITRONIC_NAME_LIST_FILE to the external name-list file." };
  }
  if (names.size === 0) return { error: "the configured name-list file has no names." };
  return { names: [...names], read };
}

/**
 * A self-hosted CI runner must read the real list from its own `.env`. A list
 * written into the job's workspace or temp directory is a stand-in.
 */
export function selfHostedListProblem(env = process.env) {
  if (env.RUNNER_ENVIRONMENT !== "self-hosted") return undefined;
  const file = env.POSITRONIC_NAME_LIST_FILE;
  if (!file) {
    return "this self-hosted runner has no POSITRONIC_NAME_LIST_FILE; set it in the runner's .env.";
  }
  const resolved = path.resolve(file);
  for (const inside of [env.GITHUB_WORKSPACE, env.RUNNER_TEMP]) {
    if (!inside) continue;
    const relative = path.relative(path.resolve(inside), resolved);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      return "POSITRONIC_NAME_LIST_FILE is inside the job's workspace or temp directory; a self-hosted runner must read the real list from its .env.";
    }
  }
  return undefined;
}
