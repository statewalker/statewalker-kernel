#!/usr/bin/env node
// The server-half tests on the runtimes named (statewalker/statewalker-root#279), else on every one
// that can start here (tests/runtimes.ts):
//
//   node scripts/test-runtimes.mjs [browser|node|wrangler|celld ...] [-- <vitest arguments>]
//
// CI runs it once per runtime, so each one passes or fails on its own.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const dash = args.indexOf("--");
const named = dash < 0 ? args : args.slice(0, dash);
const rest = dash < 0 ? [] : args.slice(dash + 1);
const ROOT = resolve(import.meta.dirname, "..");
const result = spawnSync("pnpm", ["exec", "vitest", "run", ...rest], {
  cwd: ROOT,
  stdio: "inherit",
  env: {
    ...process.env,
    NOTES_SUITE: "runtimes",
    ...(named.length ? { NOTES_RUNTIMES: named.join(",") } : {}),
  },
});
process.exit(result.status ?? 1);
