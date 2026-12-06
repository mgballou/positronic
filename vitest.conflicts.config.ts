import { configDefaults, defineConfig } from "vitest/config";
import { localArtifactExcludes } from "./vitest.config.js";

export default defineConfig({
  test: {
    include: ["**/*.{test,spec}.ts"],
    exclude: [
      ...configDefaults.exclude,
      "**/.pnpm-store/**",
      "**/coverage/**",
      ...localArtifactExcludes,
      "apps/daemon/test/conflicts/a-lane-against-lane.test.ts",
    ],
    passWithNoTests: true,
    maxWorkers: 4,
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
