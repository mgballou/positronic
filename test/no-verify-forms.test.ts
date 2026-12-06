import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isGitHookBypassCommand } from "../.claude/hooks/refuse-git-hook-bypass.js";

const bypassCommands = [
  "git commit -n -m message",
  "git commit --no-verify -m message",
  "git commit --no-veri -m message",
  "git commit -m message --no-verify",
  "git commit -nm message",
  "git commit -an",
  "FLAG=-n; git commit \"$FLAG\" -m message",
  "git commit -anm message",
  "git commit -S -n -m message",
  "git commit -S --no-verify -m message",
  "git commit -Skeyid -n -m message",
  "git commit -na -m message",
  "git commit -a -m message -n",
  "git commit \\\n  --no-verify -m message",
  "git push --no-verify origin topic",
  "git push origin topic --no-verify",
  'git push origin "$OPTION"',
  "FLAG=--no-verify; git push \"$FLAG\" origin topic",
  "env -S 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0= git status'",
  "env timeout 30 git commit -n -m bypass",
  "env --chdir=. git commit -n -m bypass",
  "git -c alias.ci='commit -n' ci",
  "git -c core.hooksPath=/tmp/disabled commit -m message",
  "git -c core.hooksPath= commit -m message",
  "git -c core.hooksPath='' push origin topic",
  "git -C /tmp -c core.hooksPath=/tmp/disabled status",
  "command git -c core.hooksPath=/tmp/disabled status",
  "command -p git commit -n -m bypass",
  "timeout 30 git commit -n -m bypass",
  "gtimeout 30 git commit -n -m bypass",
  "/usr/bin/git commit -n -m message",
  "(git commit -n -m message)",
  "( git commit -n -m message )",
  "bash -c 'git commit -n -m message'",
  "bash -c \"$(printf 'git commit -n -m x')\"",
  "sh -lc 'git -c core.hooksPath=/tmp/disabled status'",
  'echo "$(git -c core.hooksPath= commit -m bypass)"',
  'printf "%s" "$(git commit -n -m bypass)"',
  "echo `git -c core.hooksPath= status`",
  "git config core.hooksPath /tmp/disabled",
  "git config --global core.hooksPath ''",
  "git config --edit",
  "git config edit",
  "git config --global edit",
  "git config --global --edit",
  "git config --file .git/config -e",
  "git config --unset-regexp '^core\\.hooksPath$'",
  "git config --unset-regexp '^core[.]hookspath$'",
  "git config --local --remove-section core",
  "git config --local --rename-section core disabled",
  "git config --unset core.hooksPath",
  "git config unset core.hooksPath",
  "git config --global unset core.hooksPath",
  "git config unset --all core.hooksPath",
  "git config --unset-all core.hooksPath",
  "git config alias.ci '!git commit -n -m bypass'; git ci",
  "git config alias.ci commit; git ci -n -m message",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/disabled git status",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0= git commit -m message",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0='' git status",
  "env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/disabled git status",
  "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/disabled; git status",
  "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/tmp/disabled'\" git status",
  "KEY=core.hooksPath; GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=$KEY GIT_CONFIG_VALUE_0= git status",
  "GIT_CONFIG_PARAMETERS=\"'core.hooksPath'='/tmp/disabled'\" git status",
  "GIT_ARGS='-c core.hooksPath=/tmp/disabled'; git $GIT_ARGS status",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.ci GIT_CONFIG_VALUE_0='commit -n -m bypass' git ci",
  "cat <(git commit -n -m bypass)",
  "git commit --no-verify -m message # bypass hooks",
  "git merge --no-verify topic",
  "git am --no-verify patch.mbox",
  "git rebase --no-verify main",
  "git merge topic --no-verify",
  "git am --no-verify --3way patch.mbox",
  "git rebase main --no-verify",
  "time git commit -n -m x",
  "{ git commit -n -m x; }",
  "> /tmp/out git commit -n -m x",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/disabled; git status",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0= git commit -m message; GIT_CONFIG_COUNT=0 git status",
  "if true; then git commit -n -m message; fi",
  "if git -c core.hooksPath= status; then echo unsafe; fi",
  "eval 'git commit -n -m message'",
  "eval \"$GIT_COMMAND\"",
  "python3 -c 'import subprocess; subprocess.run([\"git\",\"commit\",\"-n\",\"-m\",\"bypass\"], check=True)'",
  "python3 -c 'import subprocess; subprocess.run([\"git\",\"commit\",\"-\" + \"n\",\"-m\",\"bypass\"])'",
  "python3 -c 'import subprocess; subprocess.run([\"g\"+\"it\",\"commit\",\"-n\"])'",
  "awk 'BEGIN { system(\"git push --no-verify origin topic\") }'",
  "echo x | awk '{ system(\"git commit -n -m x\") }'",
  "case x in x) git commit -n -m x;; esac",
  "g=git; $g commit -n -m message",
  "f(){ git commit -n -m bypass; }; f",
  "printf x | xargs sh -c 'git commit -n -m bypass'",
  "echo x | xargs git commit -n -m bypass",
  "echo x | xargs -J % git commit -n -m bypass",
  "echo x | xargs -I {} -R 1 git commit -n -m bypass",
  "echo x | xargs -S 4096 git commit -n -m bypass",
  `echo ok # <<EOF\ngit commit -n -m bypass\nEOF`,
  `cat <<'EOF'foo\nbody\nEOFfoo\ngit commit -n -m bypass`,
  `cat <<EOF\\\nfoo\nbody\nEOFfoo\ngit commit -n -m bypass`,
  `cat <<"EOF\\q"\nbody\nEOF\\q\ngit commit -n -m bypass`,
];

const benignCommands = [
  'git commit -m "explain the -n flag"',
  'git commit -m "do not pass --no-verify"',
  'git commit --message "-n"',
  'git commit --message --no-verify',
  "git log -n 5",
  "git push -n origin topic",
  "git config --get core.hooksPath",
  'git -C "$REPO" status',
  "git config --get core.editor",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.editor GIT_CONFIG_VALUE_0=vim git status",
  "echo 'git commit -n'",
  "bash -c 'git log -n 5'",
  "echo '$(git commit -n)'",
  'git commit -m "$(git log -n 5)"',
  'MESSAGE="commit text"; git commit -m "$MESSAGE"',
  "echo '`git commit -n`'",
  "git commit -m `git log -n 5`",
  "python3 -c 'print(\"git commit -n\")'",
  "git commit -m 'GIT_CONFIG_KEY_0=core.hooksPath'",
];

describe("Git hook bypass command detection", () => {
  it("refuses sudo with a separated long user option before a bypass command", () => {
    expect(isGitHookBypassCommand("sudo --user x git commit --no-verify")).toBe(true);
  });

  it("refuses sudo with an inline long user option before a bypass command", () => {
    expect(isGitHookBypassCommand("sudo --user=x git commit --no-verify")).toBe(true);
  });

  it("detects bypasses through an existing Git alias", () => {
    const directory = mkdtempSync(join(tmpdir(), "positronic-hook-alias-"));
    const configPath = join(directory, "config");
    writeFileSync(configPath, "[alias]\n  ci = commit -n -m bypass\n");
    try {
      expect(isGitHookBypassCommand("git ci -m message", {
        ...process.env,
        GIT_CONFIG_GLOBAL: configPath,
        GIT_CONFIG_SYSTEM: "/dev/null",
      })).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("detects bypass options after a shell line continuation", () => {
    const command = ["git commit \\", "--no-verify -m message"].join("\n");
    expect(isGitHookBypassCommand(command)).toBe(true);
  });

  it("registers the Bash pre-tool hook and direct deny rules in Claude settings", () => {
    const settingsPath = fileURLToPath(new URL("../.claude/settings.json", import.meta.url));
    const settings: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settings).toMatchObject({
      permissions: {
        deny: expect.arrayContaining([
          "Bash(git commit --no-verify *)",
          "Bash(git commit -n*)",
          "Bash(git push --no-verify *)",
        ]),
      },
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: expect.stringContaining("refuse-git-hook-bypass.ts"),
              },
            ],
          },
        ],
      },
    });
    expect((settings as { permissions: { deny: string[] } }).permissions.deny).not.toContain("Bash(git push -n*)");
  });

  it.each(bypassCommands)("refuses %s", (command) => {
    expect(isGitHookBypassCommand(command)).toBe(true);
  });

  it.each(benignCommands)("allows benign command %s", (command) => {
    expect(isGitHookBypassCommand(command)).toBe(false);
  });

  it("allows bypass-like text inside a quoted heredoc body", () => {
    const command = `git commit -m "$(cat <<'EOF'\ngit commit -n is now refused\nEOF\n)"`;
    expect(isGitHookBypassCommand(command)).toBe(false);
  });

  it("refuses a benign Git command when the hook environment sets core.hooksPath", () => {
    expect(isGitHookBypassCommand("git status", {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "",
    })).toBe(true);
  });
});

describe("Claude PreToolUse hook", () => {
  it("returns a Claude PreToolUse denial for a bypass command", () => {
    const hookPath = fileURLToPath(new URL("../.claude/hooks/refuse-git-hook-bypass.ts", import.meta.url));
    const result = spawnSync(process.execPath, ["--import", "tsx", hookPath], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git commit -nm message" } }),
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
      },
    });
  });

  it("leaves benign Bash commands to the normal permission flow", () => {
    const hookPath = fileURLToPath(new URL("../.claude/hooks/refuse-git-hook-bypass.ts", import.meta.url));
    const result = spawnSync(process.execPath, ["--import", "tsx", hookPath], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: 'git commit -m "explain the -n flag"' } }),
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("denies when the hook process inherits a core.hooksPath override", () => {
    const hookPath = fileURLToPath(new URL("../.claude/hooks/refuse-git-hook-bypass.ts", import.meta.url));
    const result = spawnSync(process.execPath, ["--import", "tsx", hookPath], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }),
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "",
      },
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
      },
    });
  });
});
