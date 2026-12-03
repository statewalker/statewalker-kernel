// The runtimes the server-half tests run on (statewalker/statewalker-root#279): the launch
// configurations of scripts/launch.mjs, each a Workers / Durable Objects runtime serving the same
// fragments unchanged.
//
//   browser   CellB in the page's origin (ServiceWorker, shard workers, SQLite WASM on OPFS);
//   node      CellB on Node (`createFragmentHost`);
//   wrangler  workerd through `wrangler dev`, standing in for Cloudflare;
//   celld     `celld dev`.
//
// `NOTES_RUNTIMES` (comma-separated) picks them, as CI's runtime matrix does, one job each. A
// runtime it names that cannot start here fails the run instead of being skipped. Without it, every
// runtime that can start here runs: wrangler when installed, celld when its binary is found.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { celldBin, type Runtime } from "../scripts/launch.mjs";

export type { Runtime };

const ROOT = resolve(import.meta.dirname, "..");
export const ALL_RUNTIMES: readonly Runtime[] = ["browser", "node", "wrangler", "celld"];

/** Why a runtime cannot start here, or `undefined` when it can. */
export function missing(runtime: Runtime): string | undefined {
  if (runtime === "wrangler" && !existsSync(join(ROOT, "node_modules", ".bin", "wrangler")))
    return "wrangler is not installed";
  if (runtime === "celld" && !existsSync(celldBin()))
    return `celld is not at ${celldBin()} (CELLD_BIN)`;
  return undefined;
}

/** The runtimes this run tests, as `NOTES_RUNTIMES` names them, else every one that can start. */
export function selectedRuntimes(env: string | undefined = process.env.NOTES_RUNTIMES): Runtime[] {
  if (env === undefined || env.trim() === "" || env.trim() === "all")
    return ALL_RUNTIMES.filter((r) => missing(r) === undefined);
  const named = env.split(",").map((r) => r.trim());
  for (const r of named) {
    if (!(ALL_RUNTIMES as readonly string[]).includes(r))
      throw new Error(`NOTES_RUNTIMES: unknown runtime "${r}" (${ALL_RUNTIMES.join(", ")})`);
    const why = missing(r as Runtime);
    if (why) throw new Error(`NOTES_RUNTIMES names ${r}, which cannot start here: ${why}`);
  }
  return named as Runtime[];
}

/** Of the runtimes a test file covers, those this run tests. */
export function runtimes<T extends Runtime>(covered: readonly T[]): T[] {
  const selected = selectedRuntimes();
  return covered.filter((r) => selected.includes(r));
}
