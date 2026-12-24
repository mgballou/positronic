import { configDefaults, defineConfig } from "vitest/config";
import { LIVE_TIMING_TESTS } from "./scripts/live-timing-tests.js";
import { localArtifactExcludes } from "./vitest.config.js";

export default defineConfig({
  test: {
    include: LIVE_TIMING_TESTS,
    exclude: [...configDefaults.exclude, "**/.pnpm-store/**", "**/coverage/**", ...localArtifactExcludes],
    passWithNoTests: true,
    globalSetup: ["./scripts/test-tmp.ts"],
    maxWorkers: 1,
    maxConcurrency: 1,
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
