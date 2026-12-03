#!/usr/bin/env node
// The launch configurations of apps/assistant: apps/notes' (../../notes/scripts/launch.mjs) on
// this app's `dist/`, the core fragments' server halves (system.tasks) run by CellB in the page
// (`browser`), CellB on Node (`node`) or `wrangler dev` (`wrangler`).
//
//   node scripts/launch.mjs <browser|node|wrangler> [--port 4173] [--data <dir>] [--peer-id <id>]
//
// `launch(mode, options)` is the same for the tests.
import "./app-root.mjs";

const launcher = await import("../../notes/scripts/launch.mjs");

export const { launch, serverFragments } = launcher;

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode = "browser", ...rest] = process.argv.slice(2);
  const flag = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i < 0 ? undefined : rest[i + 1];
  };
  const app = await launch(/** @type {"browser" | "node" | "wrangler"} */ (mode), {
    port: Number(flag("port") ?? process.env.PORT ?? 4173),
    data: flag("data"),
    peerId: flag("peer-id"),
  });
  console.log(`apps/assistant (${app.mode}) on ${app.url}`);
  const stop = () => void app.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
