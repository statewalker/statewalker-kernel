#!/usr/bin/env node
// `pnpm start`: serve the built app (run `pnpm run build` first). PORT picks the port (4180).
// Open it at http://127.0.0.1:<port>/: its sandboxes then open on http://sbx-<id>.localhost:<port>/.
import { resolve } from "node:path";
import { serveStatic } from "./static-server.mjs";

const server = await serveStatic(
  resolve(import.meta.dirname, "..", "dist"),
  Number(process.env.PORT ?? 4180),
);
console.log(`apps/sandbox on ${server.url}`);
