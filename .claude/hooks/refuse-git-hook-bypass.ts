import { spawnSync } from "node:child_process";
import { stdin, stdout } from "node:process";

type HookInput = {
  tool_name?: unknown;
  tool_input?: { command?: unknown };
};

type ShellWord = string;

const hookBypassSubcommands = new Set([
  "merge",
  "am",
  "rebase",
]);

const commandWrappers = new Set(["command", "builtin", "exec", "sudo", "nice", "nohup", "timeout", "gtimeout", "stdbuf", "time"]);
const wrapperOptionsWithValues = new Map<string, Set<string>>([
  ["sudo", new Set(["-C", "-D", "-u", "-g", "-p", "-t", "-k", "--user"])],
  ["nice", new Set(["-n"])],
  ["timeout", new Set(["-k", "-s"])],
  ["gtimeout", new Set(["-k", "-s"])],
  ["stdbuf", new Set(["-i", "-o", "-e"])],
]);
const shellCommands = new Set(["sh", "bash", "dash", "ksh", "zsh"]);
const inlineCodeInterpreters = new Set(["python", "python2", "python3", "pypy", "pypy3", "node", "nodejs", "ruby", "perl", "php"]);
const awkCommands = new Set(["awk", "gawk", "mawk", "nawk"]);
const shellControlWords = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "}", "(", ")"]);

function commandSubstitutionAt(command: string, start: number): { body: string; end: number } | undefined {
  let depth = 1;
  let quote: "single" | "double" | undefined;

  for (let index = start + 2; index < command.length; index += 1) {
    const character = command[index] ?? "";
    const next = command[index + 1] ?? "";

    if (quote === "single") {
      if (character === "'") quote = undefined;
      continue;
    }
    if (quote === "double") {
      if (character === '"') quote = undefined;
      else if (character === "\\") index += 1;
      else if (character === "$" && next === "(") {
        depth += 1;
        index += 1;
      } else if (character === ")") {
        depth -= 1;
        if (depth === 0) return { body: command.slice(start + 2, index), end: index };
      }
      continue;
    }

    if (character === "'") quote = "single";
    else if (character === '"') quote = "double";
    else if (character === "\\") index += 1;
    else if (character === "$" && next === "(") {
      depth += 1;
      index += 1;
    } else if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return { body: command.slice(start + 2, index), end: index };
    }
  }
  return undefined;
}

function backtickSubstitutionAt(command: string, start: number): { body: string; end: number } | undefined {
  for (let index = start + 1; index < command.length; index += 1) {
    const character = command[index] ?? "";
    if (character === "\\") index += 1;
    else if (character === "`") return { body: command.slice(start + 1, index), end: index };
  }
  return undefined;
}

function shellSubstitutionAt(command: string, start: number): { body: string; end: number } | undefined {
  if (command[start] === "$" && command[start + 1] === "(") return commandSubstitutionAt(command, start);
  if (command[start] === "`") return backtickSubstitutionAt(command, start);
  return undefined;
}

function processSubstitutionAt(command: string, start: number): { body: string; end: number } | undefined {
  if ((command[start] === "<" || command[start] === ">") && command[start + 1] === "(") {
    return commandSubstitutionAt(command, start);
  }
  return undefined;
}

function nestedSubstitutionAt(command: string, start: number, includeProcessSubstitution = false): { source: string; end: number; segments: ShellWord[][] } | undefined {
  const substitution = shellSubstitutionAt(command, start) ?? (includeProcessSubstitution ? processSubstitutionAt(command, start) : undefined);
  if (!substitution) return undefined;
  return {
    source: command.slice(start, substitution.end + 1),
    end: substitution.end,
    segments: shellSegments(substitution.body),
  };
}

function shellSeparatorEnd(command: string, index: number): number | undefined {
  const character = command[index];
  if (character === "\n" || character === ";") return index;
  if (character === "|" || character === "&") return command[index + 1] === character ? index + 1 : index;
  return undefined;
}

function skipShellComment(command: string, index: number): number {
  while (index < command.length && command[index] !== "\n") index += 1;
  return index;
}

type ShellScannerState = {
  segments: ShellWord[][];
  nestedSegments: ShellWord[][];
  words: ShellWord[];
  current: string;
  started: boolean;
};

function finishShellWord(state: ShellScannerState): void {
  if (state.started) state.words.push(state.current);
  state.current = "";
  state.started = false;
}

function finishShellSegment(state: ShellScannerState): void {
  finishShellWord(state);
  if (state.words.length > 0) state.segments.push(state.words);
  state.words = [];
}

function appendSubstitution(command: string, state: ShellScannerState, index: number, includeProcessSubstitution = false): number | undefined {
  const substitution = nestedSubstitutionAt(command, index, includeProcessSubstitution);
  if (!substitution) return undefined;
  state.nestedSegments.push(...substitution.segments);
  state.current += substitution.source;
  state.started = true;
  return substitution.end;
}

function heredocDelimiter(line: string, start: number): { delimiter: string; end: number } | undefined {
  let index = start + 2;
  if (line[index] === "<") return undefined;
  if (line[index] === "-") index += 1;
  while (line[index] === " " || line[index] === "\t") index += 1;
  let quote: "single" | "double" | undefined;
  let delimiter = "";
  while (index < line.length) {
    const character = line[index] ?? "";
    if (quote === "single") {
      if (character === "'") quote = undefined;
      else delimiter += character;
      index += 1;
      continue;
    }
    if (quote === "double") {
      if (character === '"') quote = undefined;
      else if (character === "\\" && index + 1 < line.length) {
        const next = line[index + 1] ?? "";
        if (["$", "`", '"', "\\"].includes(next)) {
          index += 1;
          delimiter += next;
        } else delimiter += character;
      } else delimiter += character;
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character === "'" ? "single" : "double";
      index += 1;
      continue;
    }
    if (/[\s;|&<>]/.test(character)) break;
    if (character === "\\" && index + 1 < line.length) index += 1;
    delimiter += line[index] ?? "";
    index += 1;
  }
  return delimiter ? { delimiter, end: index } : undefined;
}

function stripHeredocBodies(command: string): string {
  const output: string[] = [];
  const pending: string[] = [];
  let quote: "single" | "double" | undefined;
  const physicalLines = command.split("\n");
  for (let lineIndex = 0; lineIndex < physicalLines.length; lineIndex += 1) {
    let line = physicalLines[lineIndex] ?? "";
    if (pending.length > 0) {
      const delimiter = pending[0] ?? "";
      const content = line.replace(/^\t+/, "").replace(/\r$/, "").trimEnd();
      if (content === delimiter) pending.shift();
      output.push("");
      continue;
    }
    while (hasShellLineContinuation(line) && lineIndex + 1 < physicalLines.length) {
      line = line.replace(/\\\r?$/, "") + (physicalLines[++lineIndex] ?? "");
    }
    output.push(line);
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index] ?? "";
      if (quote === "single") {
        if (character === "'") quote = undefined;
        continue;
      }
      if (quote === "double") {
        if (character === '"') quote = undefined;
        else if (character === "\\") index += 1;
        continue;
      }
      if (character === "'") quote = "single";
      else if (character === '"') quote = "double";
      else if (character === "\\") index += 1;
      else if (character === "#" && (index === 0 || /[\s;|&()]/.test(line[index - 1] ?? ""))) break;
      else if (character === "<" && line[index + 1] === "<") {
        const here = heredocDelimiter(line, index);
        if (here) {
          pending.push(here.delimiter);
          index = here.end - 1;
        }
      }
    }
  }
  return output.join("\n");
}

function hasShellLineContinuation(line: string): boolean {
  const withoutCarriageReturn = line.replace(/\r$/, "");
  const trailingBackslashes = /\\+$/.exec(withoutCarriageReturn)?.[0].length ?? 0;
  return trailingBackslashes % 2 === 1;
}

function shellSegments(command: string): ShellWord[][] {
  const source = stripHeredocBodies(command);
  const state: ShellScannerState = { segments: [], nestedSegments: [], words: [], current: "", started: false };
  let quote: "single" | "double" | undefined;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    const next = source[index + 1] ?? "";

    if (quote === "single") {
      if (character === "'") quote = undefined;
      else state.current += character;
      continue;
    }

    if (quote === "double") {
      if (character === '"') quote = undefined;
      else if (character === "\\" && next !== "") {
        if (next === "\n") index += 1;
        else if (next === "\r" && source[index + 2] === "\n") index += 2;
        else {
          state.current += next;
          index += 1;
        }
      } else {
        const end = appendSubstitution(source, state, index);
        if (end === undefined) state.current += character;
        else index = end;
      }
      continue;
    }

    const substitutionEnd = appendSubstitution(source, state, index, true);
    if (substitutionEnd !== undefined) {
      index = substitutionEnd;
      continue;
    }
    if (character === "'") {
      quote = "single";
      state.started = true;
      continue;
    }
    if (character === '"') {
      quote = "double";
      state.started = true;
      continue;
    }
    if (character === "\\" && next !== "") {
      if (next === "\n") index += 1;
      else if (next === "\r" && source[index + 2] === "\n") index += 2;
      else {
        state.current += next;
        state.started = true;
        index += 1;
      }
      continue;
    }
    if (character === "#" && !state.started) {
      index = skipShellComment(source, index);
      finishShellSegment(state);
      continue;
    }
    if (character === " " || character === "\t" || character === "\r") {
      finishShellWord(state);
      continue;
    }
    const separatorEnd = shellSeparatorEnd(source, index);
    if (separatorEnd !== undefined) {
      index = separatorEnd;
      finishShellSegment(state);
      continue;
    }
    state.current += character;
    state.started = true;
  }

  finishShellSegment(state);
  return [...state.segments, ...state.nestedSegments];
}

function splitAssignment(word: string): [string, string] | undefined {
  const equalsIndex = word.indexOf("=");
  if (equalsIndex <= 0) return undefined;
  const name = word.slice(0, equalsIndex);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
  return [name, word.slice(equalsIndex + 1)];
}

function configKeyIsHooksPath(value: string): boolean {
  return value.split("=", 1)[0]?.toLowerCase() === "core.hookspath";
}

function hasEnvironmentHooksPathConfig(assignments: Map<string, string>): boolean {
  const count = Number(assignments.get("GIT_CONFIG_COUNT") ?? "0");
  if (Number.isInteger(count) && count > 0) {
    for (let index = 0; index < count; index += 1) {
      const key = assignments.get(`GIT_CONFIG_KEY_${index}`);
      const value = assignments.get(`GIT_CONFIG_VALUE_${index}`);
      if (key?.toLowerCase() === "core.hookspath" && value !== undefined) return true;
    }
  }

  const parameters = assignments.get("GIT_CONFIG_PARAMETERS") ?? "";
  return /(?:^|\s)'?core\.hookspath'?\s*=/i.test(parameters);
}

function hasDynamicGitConfigEnvironment(assignments: Map<string, string>): boolean {
  for (const [name, value] of assignments) {
    if ((/^GIT_CONFIG_KEY_\d+$/.test(name) || name === "GIT_CONFIG_COUNT" || name === "GIT_CONFIG_PARAMETERS") && hasShellExpansion(value)) {
      return true;
    }
  }
  return false;
}

function assignmentPrefixEnd(words: ShellWord[]): number {
  let index = 0;
  while (splitAssignment(words[index] ?? "")) index += 1;
  return index;
}

function skipLeadingRedirections(words: ShellWord[], start: number): number {
  let index = start;
  while (index < words.length) {
    const word = words[index] ?? "";
    const match = /^(?:\d+)?(?:<<<|<<-|<<|>>|<>|>&|<&|&>>|&>|>|<)(.*)$/.exec(word);
    if (!match) break;
    index += 1;
    if (match[1] === "" && index < words.length) index += 1;
  }
  return index;
}

function commandStart(words: ShellWord[]): number {
  let index = assignmentPrefixEnd(words);
  while (shellControlWords.has(words[index] ?? "")) index += 1;
  index = skipLeadingRedirections(words, index);
  index = skipCommandWrappers(words, index);
  if (words[index] === "env") {
    index = skipEnvPrefix(words, index + 1);
  }
  return skipCommandWrappers(words, index);
}

function skipCommandWrappers(words: ShellWord[], start: number): number {
  let index = start;
  while (commandWrappers.has(words[index] ?? "")) {
    const wrapper = words[index] ?? "";
    index += 1;
    while ((words[index] ?? "").startsWith("-") && words[index] !== "--") {
      const option = words[index] ?? "";
      index += 1;
      const optionName = option.split("=", 1)[0] ?? option;
      if (!option.includes("=") && wrapperOptionsWithValues.get(wrapper)?.has(optionName)) index += 1;
    }
    if ((wrapper === "timeout" || wrapper === "gtimeout") && words[index] !== undefined && !words[index]?.startsWith("-")) index += 1;
    if (words[index] === "--") index += 1;
    while (splitAssignment(words[index] ?? "")) index += 1;
    index = skipLeadingRedirections(words, index);
  }
  return index;
}

function skipEnvPrefix(words: ShellWord[], start: number): number {
  let index = start;
  while (true) {
    const option = words[index] ?? "";
    if (["-i", "--ignore-environment", "-v", "--debug"].includes(option)) {
      index += 1;
      continue;
    }
    if (["-u", "--unset", "-C", "--chdir", "--argv0", "--default-signal", "--ignore-signal"].includes(option)) {
      index += 2;
      continue;
    }
    if ((option.startsWith("-u") && option.length > 2) || option.startsWith("--unset=") || option.startsWith("--chdir=") || option.startsWith("--argv0=") || option.startsWith("--default-signal=") || option.startsWith("--ignore-signal=")) {
      index += 1;
      continue;
    }
    if (option.startsWith("-C") && option.length > 2) {
      index += 1;
      continue;
    }
    break;
  }
  if (words[index] === "--") index += 1;
  while (splitAssignment(words[index] ?? "")) index += 1;
  return index;
}

function inlineAliasConfig(value: string): [string, string] | undefined {
  const equalsIndex = value.indexOf("=");
  if (equalsIndex <= 0) return undefined;
  const key = value.slice(0, equalsIndex);
  if (!key.toLowerCase().startsWith("alias.") || key.length === "alias.".length) return undefined;
  return [key.slice("alias.".length).toLowerCase(), value.slice(equalsIndex + 1)];
}

function gitSubcommand(
  words: ShellWord[],
  start: number,
  environment: Map<string, string>,
): { index: number; hooksPathOverride: boolean; aliases: Map<string, string> } {
  let index = start + 1;
  let hooksPathOverride = false;
  const aliases = new Map<string, string>();
  while (index < words.length) {
    const word = words[index] ?? "";
    if (word === "-c" || word === "--config-env") {
      const config = words[index + 1] ?? "";
      hooksPathOverride ||= configKeyIsHooksPath(config);
      const alias = inlineAliasConfig(config);
      if (alias) aliases.set(alias[0], alias[1]);
      const environmentAlias = config.startsWith("alias.") && config.includes("=") && word === "--config-env"
        ? environment.get(config.slice(config.indexOf("=") + 1))
        : undefined;
      if (environmentAlias !== undefined && alias) aliases.set(alias[0], environmentAlias);
      index += 2;
      continue;
    }
    if (word.startsWith("-c") && word.length > 2) {
      const config = word.slice(2);
      hooksPathOverride ||= configKeyIsHooksPath(config);
      const alias = inlineAliasConfig(config);
      if (alias) aliases.set(alias[0], alias[1]);
      index += 1;
      continue;
    }
    if (word.startsWith("--config-env=")) {
      const config = word.slice("--config-env=".length);
      hooksPathOverride ||= configKeyIsHooksPath(config);
      const alias = inlineAliasConfig(config);
      const environmentAlias = config.startsWith("alias.") && config.includes("=")
        ? environment.get(config.slice(config.indexOf("=") + 1))
        : undefined;
      if (alias) aliases.set(alias[0], environmentAlias ?? "$missing-config-env-alias");
      index += 1;
      continue;
    }
    if (["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(word)) {
      index += 2;
      continue;
    }
    if (word.startsWith("--git-dir=") || word.startsWith("--work-tree=") || word.startsWith("--namespace=") || word.startsWith("--exec-path=")) {
      index += 1;
      continue;
    }
    if (word.startsWith("-") && word !== "--") {
      index += 1;
      continue;
    }
    break;
  }
  return { index, hooksPathOverride, aliases };
}

const commitOptionsWithValue = new Set(["--message", "--file", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--author", "--date", "--cleanup", "--trailer"]);
const commitShortOptionsWithValue = new Set(["m", "F", "C", "c"]);
const pushOptionsWithValue = new Set(["--receive-pack", "--exec", "--repo", "--push-option", "-o"]);
const xargsOptionsWithValue = new Set(["-a", "-d", "-E", "-e", "-I", "-i", "-J", "-L", "-l", "-n", "-P", "-R", "-S", "-s", "--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--max-procs", "--max-chars"]);

function hasDynamicGitGlobalOptions(words: ShellWord[], start: number, end: number): boolean {
  for (let index = start + 1; index < end; index += 1) {
    const word = words[index] ?? "";
    if (["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(word)) {
      index += 1;
      continue;
    }
    if (["--git-dir=", "--work-tree=", "--namespace=", "--exec-path="].some((option) => word.startsWith(option))) continue;
    if (word === "-c" || word === "--config-env") {
      if (hasShellExpansion(words[index + 1] ?? "")) return true;
      index += 1;
      continue;
    }
    if (word.startsWith("--config-env=") || (word.startsWith("-c") && word.length > 2)) {
      if (hasShellExpansion(word)) return true;
      continue;
    }
    if (hasShellExpansion(word)) return true;
  }
  return false;
}

function hasOptionUntilEndOfOptions(
  args: ShellWord[],
  longOption: string,
  shortOption?: string,
  shortValues: Set<string> = new Set(),
  longValues: Set<string> = new Set(),
): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (word === "--") return false;
    if (word === longOption || word.startsWith(`${longOption}=`)) return true;
    if (word.length >= 6 && word.startsWith("--") && longOption.startsWith(word)) return true;
    if (longValues.has(word)) {
      index += 1;
      continue;
    }
    if (!shortOption || !word.startsWith("-") || word.startsWith("--") || word === "-") continue;
    const options = word.slice(1);
    for (let optionIndex = 0; optionIndex < options.length; optionIndex += 1) {
      const option = options[optionIndex] ?? "";
      if (option === shortOption) return true;
      if (shortValues.has(option)) {
        if (optionIndex === options.length - 1) index += 1;
        break;
      }
    }
  }
  return false;
}

function configActionIndex(args: ShellWord[]): number {
  const optionsWithValue = new Set(["-f", "--file", "-t", "--type", "--blob", "--default"]);
  let index = 0;
  while ((args[index] ?? "").startsWith("-")) {
    const option = args[index] ?? "";
    if (option === "--") return index + 1;
    const optionName = option.split("=", 1)[0] ?? option;
    index += 1;
    if (!option.includes("=") && optionsWithValue.has(optionName)) index += 1;
  }
  return index;
}

function configActionArguments(args: ShellWord[], actionIndex: number): string[] {
  const positional: string[] = [];
  for (let index = actionIndex + 1; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (word === "--") {
      positional.push(...args.slice(index + 1));
      break;
    }
    if (word === "--value" || word === "-v") {
      index += 1;
      continue;
    }
    if (word.startsWith("--value=") || word.startsWith("-")) continue;
    positional.push(word);
  }
  return positional;
}

function hasConfigMutation(args: ShellWord[]): boolean {
  const actionIndex = configActionIndex(args);
  const action = args[actionIndex]?.toLowerCase();
  const actionArgument = configActionArguments(args, actionIndex)[0]?.toLowerCase();
  if (action === "edit") return true;
  if ((action === "unset" || action === "unset-all") && actionArgument === "core.hookspath") return true;
  if (action === "unset-regexp") {
    try {
      if (new RegExp(actionArgument ?? "", "i").test("core.hooksPath")) return true;
    } catch {
      // Invalid patterns cannot unset a matching key.
    }
  }
  if (args.some((word) => ["--edit", "-e"].includes(word))) return true;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (word === "--remove-section" && args[index + 1]?.toLowerCase() === "core") return true;
    if (word === "--rename-section" && args[index + 1]?.toLowerCase() === "core") return true;
    if ((word.startsWith("--remove-section=") && word.slice("--remove-section=".length).toLowerCase() === "core") ||
        (word.startsWith("--rename-section=") && word.slice("--rename-section=".length).split(",", 1)[0]?.toLowerCase() === "core")) return true;
  }
  const unsetRegexpIndex = args.indexOf("--unset-regexp");
  if (unsetRegexpIndex >= 0) {
    const pattern = args[unsetRegexpIndex + 1] ?? "";
    try {
      if (new RegExp(pattern, "i").test("core.hooksPath")) return true;
    } catch {
      // Invalid patterns cannot unset a matching key.
    }
  }
  const keyIndex = args.findIndex((word) => configKeyIsHooksPath(word));
  if (keyIndex < 0) return false;
  const isReadOnly = args.some((word) => ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l", "--show-origin", "--show-scope"].includes(word));
  if (isReadOnly) return false;
  if (args.some((word) => ["--unset", "--unset-all", "--unset-regexp", "--add", "--replace-all"].includes(word))) return true;
  const key = args[keyIndex] ?? "";
  return key.includes("=") || args.slice(keyIndex + 1).some((word) => !word.startsWith("-"));
}

function configAliasMutation(args: ShellWord[]): [string, string] | undefined {
  const isReadOnly = args.some((word) => ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l", "--show-origin", "--show-scope"].includes(word));
  if (isReadOnly || args.some((word) => ["--unset", "--unset-all", "--unset-regexp", "--edit", "-e"].includes(word))) return undefined;
  const keyIndex = args.findIndex((word) => word.toLowerCase().startsWith("alias.") && word.length > "alias.".length);
  if (keyIndex < 0) return undefined;
  const inline = inlineAliasConfig(args[keyIndex] ?? "");
  if (inline) return inline;
  const value = args.slice(keyIndex + 1).find((word) => !word.startsWith("-"));
  if (value === undefined) return undefined;
  return [(args[keyIndex] ?? "").slice("alias.".length).toLowerCase(), value];
}

function environmentGitAliases(environment: Map<string, string>): Map<string, string> {
  const aliases = new Map<string, string>();
  const count = Number(environment.get("GIT_CONFIG_COUNT") ?? "0");
  if (!Number.isInteger(count) || count <= 0) return aliases;
  for (let index = 0; index < count; index += 1) {
    const key = environment.get("GIT_CONFIG_KEY_" + index);
    const value = environment.get("GIT_CONFIG_VALUE_" + index);
    if (key?.toLowerCase().startsWith("alias.") && value !== undefined) {
      aliases.set(key.slice("alias.".length).toLowerCase(), value);
    }
  }
  return aliases;
}

function configuredGitAliases(environment: NodeJS.ProcessEnv): Map<string, string> | undefined {
  const aliases = new Map<string, string>();
  const gitEnvironment = Object.fromEntries(
    Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const result = spawnSync("git", ["config", "--get-regexp", "^alias\\."], {
    encoding: "utf8",
    env: gitEnvironment,
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) return undefined;
  for (const line of result.stdout.split(/\r?\n/)) {
    const separator = line.indexOf(" ");
    if (separator < 0) continue;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (key.toLowerCase().startsWith("alias.")) aliases.set(key.slice("alias.".length).toLowerCase(), value);
  }
  return aliases;
}

function hasShellExpansion(word: string): boolean {
  return word.includes("$") || word.includes(String.fromCharCode(96));
}

function hasDynamicVariableExpansion(word: string): boolean {
  return /\$(?:[A-Za-z_{])/.test(word);
}

function hasDynamicOptionArgument(
  args: ShellWord[],
  shortValues: Set<string> = new Set(),
  longValues: Set<string> = new Set(),
  allowDynamicAfterFirstPositional = false,
): boolean {
  let sawPositional = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (word === "--") return false;
    if (longValues.has(word)) {
      index += 1;
      continue;
    }
    const longOption = word.split("=", 1)[0] ?? "";
    if (word.includes("=") && longValues.has(longOption)) continue;
    if (!word.startsWith("-") || word.startsWith("--") || word === "-") {
      if (hasDynamicVariableExpansion(word) && !(allowDynamicAfterFirstPositional && sawPositional)) return true;
      if (word !== "-") sawPositional = true;
      continue;
    }
    const options = word.slice(1);
    let optionValueFollows = false;
    for (let optionIndex = 0; optionIndex < options.length; optionIndex += 1) {
      const option = options[optionIndex] ?? "";
      if (shortValues.has(option)) {
        optionValueFollows = true;
        if (optionIndex === options.length - 1) index += 1;
        break;
      }
    }
    if (optionValueFollows) {
      continue;
    }
    if (hasDynamicVariableExpansion(word)) return true;
  }
  return false;
}

function interpreterCodeHasGitBypass(executable: string, words: ShellWord[], start: number): boolean {
  if (!inlineCodeInterpreters.has(executable)) return false;
  for (let index = start + 1; index < words.length; index += 1) {
    const option = words[index] ?? "";
    if (!["-c", "-e", "-r", "--eval", "--run"].includes(option)) continue;
    const source = words[index + 1] ?? "";
    const startsProcess = /\b(?:subprocess|child_process|execvp|execv|execve|system|popen|spawn|execFile|execSync|spawnSync|ProcessBuilder)\b/.test(source);
    const concatenatedStrings = source.match(/(?:["'][^"']*["']\s*\+\s*)+["'][^"']*["']/g) ?? [];
    const namesGit = /\bgit\b/.test(source) || concatenatedStrings.some((expression) => {
      const literals = expression.match(/(["'])(.*?)\1/g) ?? [];
      return literals.map((literal) => literal.slice(1, -1)).join("").toLowerCase().includes("git");
    });
    if (startsProcess && namesGit) return true;
  }
  return false;
}

function shellCommandHasBypass(
  words: ShellWord[],
  shellIndex: number,
  environment: Map<string, string>,
  inheritedAliases: Map<string, string>,
  aliasDepth: number,
): boolean {
  for (let index = shellIndex + 1; index < words.length; index += 1) {
    const option = words[index] ?? "";
    if (option === "-c" || (/^-[A-Za-z]*c[A-Za-z]*$/.test(option) && option !== "--")) {
      const nestedCommand = words[index + 1];
      return nestedCommand !== undefined && shellSegments(nestedCommand).some((segment) =>
        segmentHasBypass(segment, environment, inheritedAliases, aliasDepth));
    }
  }
  return false;
}

function awkCodeHasGitBypass(words: ShellWord[], start: number, environment: Map<string, string>): boolean {
  const source = words.slice(start + 1).join(" ");
  const systemCalls = source.matchAll(/\bsystem\s*\(\s*(["'])(.*?)\1\s*\)/gs);
  const processEnvironment = Object.fromEntries(environment);
  for (const call of systemCalls) {
    const command = call[2];
    if (command && isGitHookBypassCommand(command, processEnvironment)) return true;
  }
  return false;
}

function segmentHasBypass(
  words: ShellWord[],
  environment: Map<string, string> = new Map(),
  inheritedAliases: Map<string, string> = new Map(),
  aliasDepth = 0,
): boolean {
  const start = commandStart(words);
  if (words[start - 1] === "env" && (words[start] === "-S" || words[start] === "--split-string")) {
    const splitString = words[start + 1] ?? "";
    return shellSegments(splitString).some((segment) => {
      const commandIndex = commandStart(segment);
      const splitEnvironment = new Map(environment);
      for (const word of segment.slice(0, commandIndex)) {
        const pair = splitAssignment(word);
        if (pair) splitEnvironment.set(pair[0], pair[1]);
      }
      return hasEnvironmentHooksPathConfig(splitEnvironment) || hasDynamicGitConfigEnvironment(splitEnvironment) || segmentHasBypass(segment, splitEnvironment, inheritedAliases, aliasDepth);
    });
  }
  if (/[\$`]/.test(words[start] ?? "")) return true;
  if (words[start] === "eval") return true;
  if (shellCommands.has(words[start] ?? "")) {
    return shellCommandHasBypass(words, start, environment, inheritedAliases, aliasDepth);
  }
  const executable = (words[start] ?? "").replace(/^\(+/, "").split(/[\\/]/).pop();
  if (awkCommands.has(executable ?? "") && awkCodeHasGitBypass(words, start, environment)) return true;
  if (executable === "xargs") {
    let commandIndex = start + 1;
    while ((words[commandIndex] ?? "").startsWith("-")) {
      const option = words[commandIndex] ?? "";
      const optionName = option.split("=", 1)[0] ?? option;
      if (!option.includes("=") && xargsOptionsWithValue.has(optionName)) commandIndex += 2;
      else commandIndex += 1;
    }
    const candidate = (words[commandIndex] ?? "").split(/[\\/]/).pop() ?? "";
    if (candidate === "git" && segmentHasBypass(words.slice(commandIndex), environment, inheritedAliases, aliasDepth)) return true;
    if (shellCommands.has(candidate) && shellCommandHasBypass(words.slice(commandIndex), 0, environment, inheritedAliases, aliasDepth)) return true;
  }
  if (interpreterCodeHasGitBypass(executable ?? "", words, start)) return true;
  if (executable !== "git") return false;
  return gitCommandHasBypass(words, environment, inheritedAliases, aliasDepth, start);
}

function gitCommandHasBypass(
  words: ShellWord[],
  environment: Map<string, string>,
  inheritedAliases: Map<string, string>,
  aliasDepth: number,
  start: number,
): boolean {
  const { index: subcommandIndex, hooksPathOverride, aliases } = gitSubcommand(words, start, environment);
  if (hooksPathOverride) return true;

  const subcommand = words[subcommandIndex];
  if (!subcommand || subcommand === "--") return false;
  if (hasShellExpansion(subcommand) || hasDynamicGitGlobalOptions(words, start, subcommandIndex)) return true;
  const args = words.slice(subcommandIndex + 1);
  const allAliases = new Map(inheritedAliases);
  for (const [name, value] of environmentGitAliases(environment)) allAliases.set(name, value);
  for (const [name, value] of aliases) allAliases.set(name, value);
  const alias = allAliases.get(subcommand.toLowerCase());
  if (alias !== undefined) {
    if (aliasDepth >= 8) return true;
    if (args.some(hasDynamicVariableExpansion)) return true;
    const aliasCommand = alias.startsWith("!") ? alias.slice(1) : "git " + alias;
    const aliasSegments = shellSegments(aliasCommand);
    const lastSegment = aliasSegments.at(-1);
    if (lastSegment) lastSegment.push(...args);
    return aliasSegments.some((segment) => segmentHasBypass(segment, environment, allAliases, aliasDepth + 1));
  }
  if (subcommand === "config") {
    if (args.some(hasDynamicVariableExpansion)) return true;
    if (hasConfigMutation(args)) return true;
    const aliasMutation = configAliasMutation(args);
    if (aliasMutation) {
      inheritedAliases.set(aliasMutation[0], aliasMutation[1]);
      const aliasCommand = aliasMutation[1].startsWith("!") ? aliasMutation[1].slice(1) : "git " + aliasMutation[1];
      if (shellSegments(aliasCommand).some((segment) => segmentHasBypass(segment, environment, inheritedAliases, aliasDepth + 1))) return true;
    }
    return false;
  }
  if (subcommand === "commit") {
    if (hasDynamicOptionArgument(args, commitShortOptionsWithValue, commitOptionsWithValue)) return true;
    return hasOptionUntilEndOfOptions(args, "--no-verify", "n", commitShortOptionsWithValue, commitOptionsWithValue);
  }
  if (subcommand === "push") {
    if (hasDynamicOptionArgument(args, new Set(["o"]), pushOptionsWithValue)) return true;
    return hasOptionUntilEndOfOptions(args, "--no-verify", undefined, new Set(["o"]), new Set(pushOptionsWithValue));
  }
  if (hookBypassSubcommands.has(subcommand)) {
    if (hasDynamicOptionArgument(args)) return true;
    return hasOptionUntilEndOfOptions(args, "--no-verify");
  }
  return false;
}

function functionBodyStart(words: ShellWord[]): number | undefined {
  const match = /^(?:function\s+[A-Za-z_][A-Za-z0-9_]*\s*|[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\))\s*\{/.exec(words.join(" "));
  if (!match) return undefined;
  return match[0].trim().split(/\s+/).length;
}

export function isGitHookBypassCommand(command: string, environment: NodeJS.ProcessEnv = process.env): boolean {
  const segments = shellSegments(command);
  const exported = new Map(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const aliases = command.includes("git") ? configuredGitAliases(environment) : new Map<string, string>();
  if (aliases === undefined) return true;
  let inFunctionBody = false;
  let inCaseBody = false;

  for (const segment of segments) {
    if (segment[0] === "export") {
      for (const word of segment.slice(1)) {
        const pair = splitAssignment(word);
        if (pair) exported.set(pair[0], pair[1]);
      }
      if (hasEnvironmentHooksPathConfig(exported) || hasDynamicGitConfigEnvironment(exported)) return true;
      continue;
    }

    const commandIndex = commandStart(segment);
    const commandEnvironment = new Map(exported);
    for (const word of segment.slice(0, commandIndex)) {
      const pair = splitAssignment(word);
      if (pair) commandEnvironment.set(pair[0], pair[1]);
    }
    if (segment[0] === "case") inCaseBody = true;
    if (inCaseBody) {
      if (segment[0] === "esac") {
        inCaseBody = false;
        continue;
      }
      const armEnd = segment.findIndex((word, index) => word.endsWith(")") && index > 0);
      if (armEnd >= 0 && segmentHasBypass(segment.slice(armEnd + 1), commandEnvironment, aliases)) return true;
      if (segment.includes("esac")) inCaseBody = false;
      continue;
    }
    const functionStart = functionBodyStart(segment);
    if (functionStart !== undefined) {
      inFunctionBody = true;
      const body = segment.slice(functionStart);
      if (body.length > 0 && segmentHasBypass(body, commandEnvironment, aliases)) return true;
      continue;
    }
    if (inFunctionBody) {
      if (hasEnvironmentHooksPathConfig(commandEnvironment) || hasDynamicGitConfigEnvironment(commandEnvironment) || segmentHasBypass(segment, commandEnvironment, aliases)) return true;
      if (segment.includes("}")) inFunctionBody = false;
      continue;
    }
    if (hasEnvironmentHooksPathConfig(commandEnvironment) || hasDynamicGitConfigEnvironment(commandEnvironment) || segmentHasBypass(segment, commandEnvironment, aliases)) return true;

    if (commandIndex === segment.length) {
      for (const word of segment) {
        const pair = splitAssignment(word);
        if (pair) exported.set(pair[0], pair[1]);
      }
    }
  }
  return false;
}

async function runHook(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
  let input: HookInput;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as HookInput;
  } catch {
    stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Could not inspect the Bash command, so Git hook safety cannot be confirmed.",
      },
    }));
    return;
  }

  if (input.tool_name !== "Bash") return;
  const command = input.tool_input?.command;
  if (typeof command !== "string" || !isGitHookBypassCommand(command)) return;

  stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "This command would disable or bypass the repository's Git hooks.",
    },
  }));
}

if (process.argv[1]?.endsWith("refuse-git-hook-bypass.ts")) await runHook();
