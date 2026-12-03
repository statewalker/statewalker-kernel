#!/usr/bin/env node
// Builds apps/sandbox into dist/:
//
//   dist/index.html, dist/main.js       the shell: the kernel, system.profile, system.commands,
//                                       system.security, the broker and the page
//   dist/sandbox/index.html,            the sandbox's runtime page, served on each sandbox's own
//   dist/sandbox/runtime.js             origin, under a Content-Security-Policy that gives it no
//                                       network of its own (connect-src 'none')
//   dist/archives/<id>/                 each app fragment: its root files and its client half
//                                       (client/index.js)
//   dist/sandbox-data.txt               a file the sandbox fetches through the broker, when granted
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseJsonc } from "@statewalker/kernel.core";
import { build } from "vite";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");

/** One Vite library build: ES modules, everything bundled. */
async function bundle({ entry, outDir, emptyOutDir = true }) {
  await build({
    root: ROOT,
    configFile: false,
    logLevel: "warn",
    publicDir: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      outDir,
      emptyOutDir,
      minify: true,
      sourcemap: true,
      target: "es2022",
      lib: { entry, formats: ["es"] },
      rolldownOptions: {
        output: { entryFileNames: "[name].js", chunkFileNames: "chunks/[name]-[hash].js" },
      },
    },
  });
}

async function buildFragments() {
  const ids = [];
  const fragments = join(ROOT, "fragments");
  for (const folder of readdirSync(fragments, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const source = join(fragments, folder.name);
    const manifest = parseJsonc(readFileSync(join(source, "fragment.jsonc"), "utf8")).value;
    const out = join(DIST, "archives", manifest.id);
    mkdirSync(out, { recursive: true });
    for (const file of readdirSync(source))
      if (/^fragment(\.[a-z]+)?\.jsonc$/.test(file))
        copyFileSync(join(source, file), join(out, file));
    const dir = manifest.aspects?.client?.dir ?? "client";
    if (manifest.aspects?.client)
      await bundle({ entry: { index: join(source, dir, "index.ts") }, outDir: join(out, dir) });
    ids.push(manifest.id);
  }
  return ids;
}

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sandbox</title>
    <!-- Where sandboxes open elsewhere than the loopback: an origin with {id} in its host name. -->
    <meta name="sandbox-origin" content="" />
    <style>
      body { font: 14px/1.4 system-ui, sans-serif; margin: 0 auto; max-width: 64rem; padding: 1rem; }
      main { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(20rem, 1fr)); }
      h1 { grid-column: 1 / -1; margin: 0; }
      section { border: 1px solid #ccc; border-radius: 6px; padding: 0 1rem 1rem; }
      dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 1rem; }
      dt { font-weight: 600; } dd { margin: 0; font-family: ui-monospace, monospace; }
      fieldset label { display: block; font-family: ui-monospace, monospace; }
      textarea { box-sizing: border-box; width: 100%; height: 16rem; font: 12px ui-monospace, monospace; }
      pre { white-space: pre-wrap; background: #f6f6f6; padding: 0.5rem; min-height: 2rem; }
      .frame iframe { width: 100%; height: 4rem; border: 1px dashed #999; }
      .hint { color: #555; } .error { color: #b00020; }
    </style>
    <script type="module" src="./main.js"></script>
  </head>
  <body>
    <div id="app"></div>
  </body>
</html>
`;

// The runtime page's policy: scripts only from its own origin (the runtime) and blob: (the user's
// script, evaluated as a module); no network, frames, workers, forms, images or styles. Its only
// way out is the broker's MessagePort.
const SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'self' blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const SANDBOX_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}" />
    <title>Sandbox runtime</title>
    <script type="module" src="./runtime.js"></script>
  </head>
  <body></body>
</html>
`;

rmSync(DIST, { recursive: true, force: true });
await bundle({ entry: { main: join(ROOT, "src", "main.ts") }, outDir: DIST });
await bundle({
  entry: { runtime: join(ROOT, "src", "runtime.ts") },
  outDir: join(DIST, "sandbox"),
});
const fragments = await buildFragments();
writeFileSync(join(DIST, "index.html"), PAGE);
writeFileSync(join(DIST, "sandbox", "index.html"), SANDBOX_PAGE);
writeFileSync(join(DIST, "archives", "index.json"), `${JSON.stringify({ fragments }, null, 2)}\n`);
copyFileSync(join(ROOT, "public", "sandbox-data.txt"), join(DIST, "sandbox-data.txt"));
console.log(`apps/sandbox built in ${DIST} (fragments: ${fragments.join(", ")})`);
