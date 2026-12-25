/** Real-entrypoint and release-route tests whose process deadlines are starved by full parallel load. */
export const LIVE_TIMING_TESTS = [
  "apps/daemon/test/boot.test.ts",
  "apps/daemon/test/stepup-live.test.ts",
  "apps/daemon/test/unattended-starts.test.ts",
  "apps/daemon/test/conflicts/a-lane-against-lane.test.ts",
  "apps/cli/test/cutover-e2e.test.ts",
  "apps/cli/test/init-boundary-*.test.ts",
  "apps/cli/test/install.test.ts",
  "apps/cli/test/readme.test.ts",
  "apps/cli/test/queue-edit-live.test.ts",
  "apps/cli/test/conflicts/q-lane-against-background-job.test.ts",
  "apps/daemon/test/adopted-queue-loader.test.ts",
  // Each failed a hosted Check run and passed on a rerun of the same commit (15 November to
  // 2 December): production-merge 6 times, prompt-route twice.
  "apps/daemon/test/production-merge.test.ts",
  "apps/daemon/test/prompt-route.test.ts",
  "test/migration-shadow.test.ts",
];

/** @param {string} file */
export function isLiveTimingTest(file) {
  return LIVE_TIMING_TESTS.some((pattern) => {
    if (pattern.endsWith("*.test.ts")) {
      return file.startsWith(pattern.slice(0, -"*.test.ts".length)) && file.endsWith(".test.ts");
    }
    return file === pattern;
  });
}
