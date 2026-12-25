import tseslint from "typescript-eslint";

export default tseslint.config(
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{js,cjs,mjs,ts,tsx}"],
    languageOptions: {
      globals: {
        console: "readonly",
      },
    },
    rules: {
      "max-lines-per-function": [
        "error",
        { max: 80, skipBlankLines: true, skipComments: true },
      ],
    },
  },
  {
    files: ["packages/deciding/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
  // The deciding package has no clock, no randomness and no I/O (ADR 0023).
  // Its only workspace dependency is shared vocabulary from records.
  {
    files: ["packages/deciding/src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[object.name='Date'][property.name='now']",
          message: "packages/deciding is pure: `now: Instant` is an argument, never read.",
        },
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message: "packages/deciding is pure: `now: Instant` is an argument, never read.",
        },
        {
          selector: "MemberExpression[object.name='Math'][property.name='random']",
          message: "packages/deciding is pure: randomness enters as an argument.",
        },
        {
          selector: "MemberExpression[object.name='process']",
          message: "packages/deciding is pure: no process, no environment, no I/O.",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "fs", "path", "os", "child_process", "crypto", "url", "util"],
              message: "packages/deciding must bundle for the browser: no node built-ins.",
            },
            {
              group: ["@positronic/*"],
              allowImportNames: ["CONTROL_VERBS", "ControlVerb", "ReasoningEffortSchema"],
              message:
                "packages/deciding may import only shared vocabulary from @positronic/records.",
            },
          ],
        },
      ],
    },
  },
  // Every record read and write goes through packages/runtime (ADR 0022).
  // The event log in packages/store is its own append-only contract
  // (proposal 008), and packages/deciding refuses node built-ins above.
  {
    files: ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts"],
    ignores: ["packages/runtime/**", "packages/store/**", "packages/deciding/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        ...["node:fs", "node:fs/promises", "fs", "fs/promises"].map((name) => ({
          name,
          importNames: [
            "readFile", "readFileSync", "writeFile", "writeFileSync", "appendFile", "appendFileSync",
            "rename", "renameSync", "link", "linkSync", "copyFile", "copyFileSync", "open", "openSync",
          ],
          message: "Read and write record files through @positronic/runtime.",
        })),
      ],
    },
  },
  {
    ignores: ["node_modules/**", "coverage/**", "dist/**"],
  },
);
