import { defineConfig } from "vitest/config";

/**
 * The tests that run the fragments' server halves on each runtime (statewalker/statewalker-root#279):
 * `pnpm test:runtimes` runs them (tests/runtimes.ts picks the runtimes, `NOTES_RUNTIMES`), and CI
 * runs them once per runtime. `pnpm test` runs every other test.
 */
const RUNTIME_SUITE = [
  "tests/fragments.e2e.test.ts",
  "tests/tasks.e2e.test.ts",
  "tests/remove-data.e2e.test.ts",
  "tests/lunora.e2e.test.ts",
  "tests/upgrade.e2e.test.ts",
  "tests/upgrade-tabs.e2e.test.ts",
  "tests/move-hosts.e2e.test.ts",
  "tests/secrets.e2e.test.ts",
];
const runtimeSuite = process.env.NOTES_SUITE === "runtimes";

export default defineConfig({
  test: {
    include: runtimeSuite ? RUNTIME_SUITE : ["tests/**/*.test.ts"],
    exclude: ["**/node_modules/**", ...(runtimeSuite ? [] : RUNTIME_SUITE)],
    // One file at a time there: each starts its runtime's processes (workerd, celld), and the
    // test of a failed wrangler launch counts them.
    fileParallelism: !runtimeSuite,
    // The browser tests start a server and Chromium once per file.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Chromium takes its language from the environment, and the app translates itself to it
    // (system.l10n): on a French machine the tests would see French labels. Pin English.
    env: { LANG: "en_US.UTF-8", LANGUAGE: "en", LC_ALL: "en_US.UTF-8" },
  },
});
