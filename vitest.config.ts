import { configDefaults, defineConfig } from "vitest/config";
import { LIVE_TIMING_TESTS } from "./scripts/live-timing-tests.js";

export const localArtifactExcludes = ["**/.codex-*/**", "**/.tmp-*/**"];

export default defineConfig({
  test: {
    include: ["**/*.{test,spec}.ts"],
    exclude: [...configDefaults.exclude, "**/.pnpm-store/**", "**/coverage/**", ...localArtifactExcludes, ...LIVE_TIMING_TESTS],
    passWithNoTests: true,
    globalSetup: ["./scripts/test-tmp.ts"],
    maxWorkers: 4,
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
