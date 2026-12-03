#!/usr/bin/env node
// The launch configurations of apps/notes (statewalker/statewalker-root#259), or of the app
// STATEWALKER_APP_ROOT names (scripts/app-root.mjs): the built app (`dist/`,
// `pnpm run build` first) with its fragments' server halves served at `/fragments/{id}/…` by
//
//   browser   CellB in the page's origin: a ServiceWorker and a pool of shard workers the tabs
//             share (src/fragment-servers.ts); this server serves files only;
//   node      CellB on Node: one fragment host holding every server half (`createFragmentHost`),
//             its data under `--data` (memory by default); `/peers/<peer-id>/fragments/…` too;
//   wrangler  `wrangler dev` (workerd), one per server half, each fragment's Worker routing
//             `/fragments/<id>/…` to its fragment DO; this server forwards to it;
//   celld     `celld dev`, the same way: one per server half, bundled by wrangler (`deploy
//             --dry-run`), the binary at CELLD_BIN, else ~/.cache/celld/celld
//             (statewalker/statewalker-root#279).
//
// Each server configuration runs the version of a server half an upgrade or a rollback swapped in
// (`POST /_launch/fragments/<id>/version`, statewalker/statewalker-root#262 and #543), its data
// kept; wrangler and celld apply its class migrations as scripts/dev-migrations.mjs says.
//
//   node scripts/launch.mjs <browser|node|wrangler|celld> [--port 4173] [--data <dir>] [--peer-id <id>]
//
// Discovery and the endpoints (statewalker/statewalker-root#260), on `node` and `wrangler` here (on
// `browser`, the ServiceWorker: src/fragments-sw.ts), each also under `/peers/<peer-id>/`:
//
//   GET  /.well-known/host.json                   this host: runtime, version, bindings, limits
//   GET  /fragments/<id>/.well-known/openapi.json the archive's catalogue; no server half reached
//   GET  /fragments/.well-known/index.json        \
//   POST /fragments/<id>/<http path>               > relayed to an open page of the app, which
//   POST /fragments/<id>/.well-known/mcp           | answers from the bus as the caller's
//   POST /.well-known/mcp                         /  capability allows (src/endpoints.ts)
//
// The page holds `GET /_launch/endpoints` (an event stream of `{ id, request }`) and posts each
// answer to `/_launch/endpoints/<id>`. With no page open, the relayed endpoints answer 503.
//
// `launch(mode, options)` is the same for the tests.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { APP_NAME, APP_PACKAGE, APP_ROOT } from "./app-root.mjs";
import {
  planWranglerMigrations,
  RUNTIME_MIGRATIONS,
  unsupportedMigrations,
} from "./dev-migrations.mjs";
import { answerPlacement, placementOf, readPlacementRecord } from "./placement.mjs";
import { serveStatic } from "./static-server.mjs";
import { bridgeUpgrade } from "./ws-bridge.mjs";

const ROOT = APP_ROOT;
/** Headers of one connection, never forwarded to the next (RFC 9110 §7.6.1), and `host`. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "host",
];
const DIST = join(ROOT, "dist");
const BUILD = `pnpm --filter ${APP_PACKAGE}... run build`;

// The built app and the built packages it imports (statewalker/statewalker-platform#90): without
// them, say how to build them rather than fail on a module the build would have written.
const notBuilt = (what) =>
  new Error(`${what} is not built: run \`${BUILD}\` from the repository root first`);
if (!existsSync(join(DIST, "index.html"))) fail(notBuilt(APP_NAME));
const { parseJsonc } = await import("@statewalker/kernel.core").catch((error) =>
  fail(error?.code === "ERR_MODULE_NOT_FOUND" ? notBuilt("@statewalker/kernel.core") : error),
);
const { coreServerFragments } = await import("./core-fragments.mjs");
const { catalogueHttpPaths, endpointRoute, ownPath } = await import("@statewalker/system.commands");
const PLATFORM = JSON.parse(readFileSync(join(ROOT, "platform.json"), "utf8"));

/** Run from the command line, a message and exit 1; imported (the tests), a thrown error. */
function fail(error) {
  if (import.meta.url !== `file://${process.argv[1]}`) throw error;
  console.error(error.message);
  process.exit(1);
}

/**
 * The fragments whose server halves a server host runs: the platform's core ones
 * (scripts/core-fragments.mjs), then the app's own.
 */
export function serverFragments() {
  return [
    ...coreServerFragments().map(({ id, dir }) => ({ id, dir, version: versionOf(dir) })),
    ...appServerFragments(),
  ];
}

/** A fragment's version, as its manifest (`fragment.jsonc`) says. */
function versionOf(dir) {
  return String(parseJsonc(readFileSync(join(dir, "fragment.jsonc"), "utf8")).value.version);
}

/**
 * The commands that run scripts on this host (`x-host-job`, statewalker-root#411): those of each
 * built archive whose fragment requires the `host-jobs` binding, the script inside that archive.
 */
function hostJobCommands() {
  const archives = join(DIST, "archives");
  const found = [];
  if (!existsSync(archives)) return found;
  for (const folder of readdirSync(archives, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const root = join(archives, folder.name);
    const read = (file) =>
      existsSync(join(root, file))
        ? parseJsonc(readFileSync(join(root, file), "utf8")).value
        : undefined;
    const manifest = read("fragment.jsonc");
    if (!manifest?.bindings?.includes("host-jobs")) continue;
    for (const extension of read("fragment.client.jsonc")?.extensions ?? []) {
      const operation = extension.point === "commands" ? extension.data?.operation : undefined;
      const script = operation?.["x-host-job"]?.script;
      if (typeof script === "string" && extension.data?.exposures?.task)
        found.push({ command: `${manifest.id}/${operation.operationId}`, root, script });
    }
  }
  return found;
}

/** The host's system.tasks queue, as its fragment DO serves it (`POST /fragments/system.tasks/queue`). */
async function hostQueueStore(host) {
  const { queueErrorFromData, remoteQueueStore } = await import("@statewalker/system.tasks");
  return remoteQueueStore(async (operation) => {
    const response = await host.fetch(
      new Request("http://127.0.0.1/fragments/system.tasks/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(operation),
      }),
    );
    const body = await response.json().catch(() => ({}));
    if (!response.ok)
      throw queueErrorFromData({
        error: body.error ?? `system.tasks answered ${response.status}`,
        ...(body.code ? { code: body.code } : {}),
      });
    return body.value;
  });
}

/** The app's fragments that have a server half: their id and source folder. */
function appServerFragments() {
  const fragments = join(ROOT, "fragments");
  const found = [];
  for (const folder of readdirSync(fragments, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const dir = join(fragments, folder.name);
    const manifest = parseJsonc(readFileSync(join(dir, "fragment.jsonc"), "utf8")).value;
    if (manifest.aspects?.server)
      found.push({ id: manifest.id, dir, version: String(manifest.version) });
  }
  return found;
}

/** The names this host answers to: it listens on the loopback address only. */
const LOCAL_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * A request to a server half from anywhere but this app's pages: one a browser says comes from
 * another site (`Sec-Fetch-Site`), or one addressed to another name (`Host`: a page of a domain
 * rebound to 127.0.0.1 is same-origin to itself). The fragments' DOs trust the app's pages only.
 */
function fromElsewhere(request, allowed = NO_ORIGINS) {
  const site = request.headers.get("sec-fetch-site");
  if (
    site !== null &&
    site !== "same-origin" &&
    site !== "none" &&
    !allowedOrigin(request, allowed)
  )
    return true;
  const host = request.headers.get("host") ?? "";
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return !LOCAL_NAMES.has((name ?? "").toLowerCase());
}

const NO_ORIGINS = new Set();

/**
 * The origin of a request from another origin this host lets in (`allowOrigins`: the pages of an
 * app whose fragment was moved here, statewalker/statewalker-root#263), or undefined.
 */
function allowedOrigin(request, allowed) {
  const origin = request.headers.get("origin");
  return origin !== null && allowed.has(origin) ? origin : undefined;
}

/** `response` with the CORS headers an allowed origin's page needs to read it. */
function withCors(response, origin) {
  if (!origin) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.append("vary", "Origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** The answer to a CORS preflight: allowed for an allowed origin, refused for any other. */
function preflight(request, allowed) {
  const origin = allowedOrigin(request, allowed);
  if (!origin) return refusedElsewhere();
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
      "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? "",
      "access-control-max-age": "600",
      vary: "Origin",
    },
  });
}

/**
 * The body types a page of another origin can POST without a preflight (CORS-safelisted), and no
 * type at all (a no-cors Blob without one): a server half never takes them, so a site elsewhere
 * cannot write to a DO even in a browser that sends no `Sec-Fetch-Site`
 * (statewalker/statewalker-kernel#76). JSON, and any other type, needs a preflight, never answered.
 */
const SIMPLE_TYPES = new Set([
  "",
  "text/plain",
  "application/x-www-form-urlencoded",
  "multipart/form-data",
]);

/** A POST another site could have sent without a preflight. */
function simplePost(request) {
  if (request.method !== "POST") return false;
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  return SIMPLE_TYPES.has(type);
}

const refusedSimple = () =>
  new Response("a server half takes a POST as JSON (or another type a preflight guards)", {
    status: 415,
    headers: { "content-type": "text/plain" },
  });

const refusedElsewhere = () =>
  new Response("the fragments' server halves answer only this app's pages", {
    status: 403,
    headers: { "content-type": "text/plain" },
  });

/**
 * `POST /_launch/fragments/<id>/data/remove`: "remove with data" of a fragment's server half on
 * this host (statewalker/statewalker-kernel#73), the shell's `removeServerData` in the `server`
 * launch configuration. Its DO storage is deleted and the server half starts again empty, ready
 * for a reinstall. Answers the fragment's id, or the refusal.
 */
const REMOVE_DATA = /^\/_launch\/fragments\/([^/]+)\/data\/remove$/;

/** The fragment a "remove with data" request names, or undefined for any other request. */
function removeDataOf(request) {
  const match = REMOVE_DATA.exec(new URL(request.url).pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

/** `run()` for an id, one at a time per id, whatever each one's end. */
function oneAtATimeRun() {
  const last = new Map();
  return (id, run) => {
    const next = (last.get(id) ?? Promise.resolve()).then(run);
    const settled = next.catch(() => {});
    last.set(id, settled);
    void settled.then(() => {
      if (last.get(id) === settled) last.delete(id);
    });
    return next;
  };
}

/**
 * `POST /_launch/fragments/<id>/version` `{ version }`: run that version of a fragment's server half
 * on this host (statewalker/statewalker-root#262), the shell's `serverHalf` in the `node`
 * configuration: what an upgrade or a rollback swapped in. Its data is kept, and CellB applies the
 * migrations of its wrangler.jsonc the data has not had, once per tag. Answers
 * `{ version, unsupported }`: the version it runs, and what CellB could not apply, a migration among
 * them. A server half the host does not run is left alone.
 */
const SWAP_VERSION = /^\/_launch\/fragments\/([^/]+)\/version$/;

/** The fragment a version request names, or undefined for any other request. */
function versionRequestOf(request) {
  const match = SWAP_VERSION.exec(new URL(request.url).pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

/**
 * The versions of a fragment's server half a server host can run: its folder's, and each of its
 * `upgrades/<version>/` (a wrangler.jsonc whose `main` is the fragment's code).
 */
function versionDirs({ dir, version }) {
  const dirs = new Map([[version, dir]]);
  const upgrades = join(dir, "upgrades");
  if (existsSync(upgrades))
    for (const folder of readdirSync(upgrades, { withFileTypes: true }))
      if (folder.isDirectory() && existsSync(join(upgrades, folder.name, "wrangler.jsonc")))
        dirs.set(folder.name, join(upgrades, folder.name));
  return dirs;
}

/** The server half in `dir`'s wrangler.jsonc, or undefined. */
function wranglerConfig(dir) {
  if (!dir || !existsSync(join(dir, "wrangler.jsonc"))) return undefined;
  return parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).value;
}

/** The class migrations of the server half in `dir` (its wrangler.jsonc's `migrations`). */
function classMigrations(dir) {
  const migrations = wranglerConfig(dir)?.migrations;
  return Array.isArray(migrations) ? migrations.filter((m) => m && typeof m.tag === "string") : [];
}

/** The migration tags of the server half in `dir`. */
function migrationTags(dir) {
  return classMigrations(dir).map((m) => m.tag);
}

/** The refusal of running `dir` over data migrated by `currentDir`'s migrations, or undefined. */
function lackingRefusal(currentDir, dir, version, current) {
  const lacking = migrationTags(currentDir).filter((tag) => !migrationTags(dir).includes(tag));
  if (!lacking.length) return undefined;
  return Object.assign(
    new Error(
      `its data has had the migrations ${lacking.join(", ")}, which ${version} lacks: this host keeps running ${current}`,
    ),
    { status: 409 },
  );
}

/** The version each server half runs, as the host last swapped it (`<data>/versions.json`). */
function readVersions(data) {
  if (data === undefined || !existsSync(join(data, "versions.json"))) return {};
  try {
    return JSON.parse(readFileSync(join(data, "versions.json"), "utf8"));
  } catch {
    return {};
  }
}

/** Runs a version request with `swap(id, version)`, as the app's own pages may ask it. */
async function answerVersion(request, id, swap, allowed = NO_ORIGINS) {
  if (fromElsewhere(request, allowed)) return refusedElsewhere();
  if (request.method !== "POST")
    return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  if (simplePost(request)) return refusedSimple();
  const version = (await request.json().catch(() => ({})))?.version;
  if (typeof version !== "string")
    return new Response("the body names no version", {
      status: 400,
      headers: { "content-type": "text/plain" },
    });
  try {
    return Response.json(await swap(id, version));
  } catch (error) {
    return new Response(`${id} ${version}: ${error?.message ?? error}`, {
      status: error?.status ?? 500,
      headers: { "content-type": "text/plain" },
    });
  }
}

/** Runs a "remove with data" request with `remove(id)`, as the app's own pages may ask it. */
async function answerRemoveData(request, id, known, remove, allowed = NO_ORIGINS) {
  if (fromElsewhere(request, allowed)) return refusedElsewhere();
  if (request.method !== "POST")
    return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  if (simplePost(request)) return refusedSimple();
  if (!known(id))
    return new Response(`no fragment "${id}" on this host`, {
      status: 404,
      headers: { "content-type": "text/plain" },
    });
  try {
    await remove(id);
    return Response.json({ removed: id });
  } catch (error) {
    return new Response(`${id}: its data was not removed: ${error?.message ?? error}`, {
      status: 500,
      headers: { "content-type": "text/plain" },
    });
  }
}

/** `/fragments/<id>/…`, or `/peers/<peerId>/fragments/<id>/…` naming this host: the fragment's. */
function fragmentOf(pathname, peerId) {
  let path = pathname;
  if (peerId !== undefined) {
    const self = `/peers/${encodeURIComponent(peerId)}/`;
    if (path.startsWith(self)) path = path.slice(self.length - 1);
  }
  const match = /^\/fragments\/([^/]+)(\/.*)?$/.exec(path);
  if (!match) return undefined;
  try {
    return { id: decodeURIComponent(match[1]), path };
  } catch {
    return undefined;
  }
}

/** A fragment's catalogue in its built archive (`archives/<id>/openapi.json`), or undefined. */
function catalogueOf(id) {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) return undefined;
  const file = join(DIST, "archives", id, "openapi.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

/** The endpoint a request names (statewalker-root#260), a `/peers/<self>/…` path read as the plain one. */
function endpointOf(request, peerId) {
  const path = ownPath(new URL(request.url).pathname, peerId);
  return endpointRoute(path, request.method, (id) => catalogueHttpPaths(catalogueOf(id)));
}

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/** This host's description: CellB's on `node`, wrangler's on `wrangler`, and the platform's. */
async function hostJson(mode, bindings) {
  const cellb = await import("@statewalker/cellb");
  let description;
  if (mode === "node") {
    // The fragment host gives its projects module loading and service bindings between fragments.
    description = await cellb.hostDescription({
      runtime: "cellb-node",
      host: { loadModules: true, services: true },
    });
  } else {
    const wrangler = JSON.parse(
      readFileSync(join(ROOT, "node_modules", "wrangler", "package.json"), "utf8"),
    );
    const note = "as wrangler dev runs it (some bindings reach Cloudflare's own services)";
    description = {
      $schema: cellb.HOST_DESCRIPTION_SCHEMA,
      runtime: "wrangler",
      version: wrangler.version,
      bindings: Object.fromEntries(cellb.BINDING_KINDS.map((k) => [k, { supported: true, note }])),
      supported: [...cellb.BINDING_KINDS],
      unsupported: [],
      compatibilityFlags: [],
      limits: {},
    };
  }
  return jsonResponse({ ...description, platform: { version: PLATFORM.version, bindings } });
}

/** The host's answer to its own documents: host.json, a fragment's openapi.json. */
async function ownDocument(route, mode, bindings) {
  if (route.kind === "host") return hostJson(mode, bindings);
  const catalogue = catalogueOf(route.fragment);
  return catalogue
    ? jsonResponse(catalogue)
    : new Response(`no catalogue for fragment "${route.fragment}" on this host`, {
        status: 404,
        headers: { "content-type": "text/plain" },
      });
}

const ENDPOINTS_STREAM = "/_launch/endpoints";
const ENDPOINT_ANSWER = /^\/_launch\/endpoints\/([^/]+)$/;
const RELAY_TIMEOUT = 30_000;

/**
 * The relay to the app's open pages (statewalker-root#260): each page holds an event stream; a
 * relayed request goes to the page that connected last, and waits for its answer.
 */
function createRelay() {
  const pages = [];
  const waiting = new Map();
  const encoder = new TextEncoder();
  return {
    /** `GET /_launch/endpoints`: the page's event stream. */
    stream() {
      let page;
      const body = new ReadableStream({
        start(controller) {
          page = {
            send: (event) =>
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
            close: () => {
              try {
                controller.close();
              } catch {}
            },
          };
          pages.push(page);
          controller.enqueue(encoder.encode(": connected\n\n"));
        },
        cancel() {
          const i = pages.indexOf(page);
          if (i >= 0) pages.splice(i, 1);
        },
      });
      return new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        },
      });
    },
    /** `POST /_launch/endpoints/<id>`: a page's answer. */
    async answer(id, request) {
      const pending = waiting.get(id);
      if (!pending) return new Response("no such request waits", { status: 404 });
      waiting.delete(id);
      pending(await request.json());
      return new Response(null, { status: 204 });
    },
    /** A request for the shell, answered by an open page. */
    async relay(request) {
      const page = pages[pages.length - 1];
      if (!page)
        return new Response("no page of the app is open to answer this request", {
          status: 503,
          headers: { "content-type": "text/plain" },
        });
      const id = randomUUID();
      const body =
        request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
      const relayed = {
        method: request.method,
        url: request.url,
        headers: [...request.headers],
        ...(body !== "" ? { body } : {}),
      };
      const answered = new Promise((resolve) => {
        waiting.set(id, resolve);
        setTimeout(() => {
          if (waiting.delete(id)) resolve(undefined);
        }, RELAY_TIMEOUT).unref();
      });
      page.send({ id, request: relayed });
      const response = await answered;
      if (!response)
        return new Response("the page did not answer in time", {
          status: 504,
          headers: { "content-type": "text/plain" },
        });
      const empty = response.status === 202 || response.status === 204;
      return new Response(empty && response.body === "" ? null : response.body, {
        status: response.status,
        headers: response.headers,
      });
    },
    close() {
      for (const page of pages.splice(0)) page.close();
    },
  };
}

/**
 * The endpoints' share of a server host's requests: the host's own documents, the relayed
 * endpoints and the relay's own paths. Undefined for any other request. Same guards as the
 * server halves: this app's pages, or a caller that is no browser page of another site.
 */
async function answerEndpoints(request, { mode, peerId, relay, bindings }) {
  const { pathname } = new URL(request.url);
  const answering = ENDPOINT_ANSWER.exec(pathname);
  const route =
    pathname === ENDPOINTS_STREAM || answering ? undefined : endpointOf(request, peerId);
  if (!route && pathname !== ENDPOINTS_STREAM && !answering) return undefined;
  if (fromElsewhere(request)) return refusedElsewhere();
  if (simplePost(request)) return refusedSimple();
  if (pathname === ENDPOINTS_STREAM) return relay.stream();
  if (answering) return relay.answer(decodeURIComponent(answering[1]), request);
  if (route.kind === "host" || route.kind === "openapi") return ownDocument(route, mode, bindings);
  return relay.relay(request);
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", () => done(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  await new Promise((done) => server.close(() => done(undefined)));
  return port;
}

/** `wrangler dev` for one server half; resolves once it answers. */
async function wranglerDev({ id, dir }, { persistTo, secret }) {
  const port = await freePort();
  const inspector = await freePort();
  const bin = join(ROOT, "node_modules", ".bin", "wrangler");
  const args = [
    "dev",
    "--port",
    String(port),
    "--inspector-port",
    String(inspector),
    "--ip",
    "127.0.0.1",
  ];
  if (persistTo) args.push("--persist-to", join(persistTo, id));
  // Its Worker takes only requests carrying this launch's secret (statewalker-kernel#78): its own
  // port, which a page could find, bypasses this server's checks otherwise.
  if (secret) args.push("--var", `LAUNCH_SECRET:${secret}`);
  // Its own process group (wrangler starts workerd as its children): stopped as a whole, and
  // whenever this process exits, however it exits.
  const child = spawn(bin, args, {
    cwd: dir,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const killGroup = (signal) => {
    try {
      process.kill(-(/** @type {number} */ (child.pid)), signal);
    } catch {
      // gone already
    }
  };
  const onExit = () => killGroup("SIGKILL");
  process.once("exit", onExit);
  child.once("exit", () => process.off("exit", onExit));
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (child.exitCode !== null)
      throw new Error(`wrangler dev for ${id} exited:\n${log.slice(-2000)}`);
    try {
      await fetch(`${base}/`);
      break;
    } catch {
      if (i > 600) {
        killGroup("SIGKILL");
        throw new Error(`wrangler dev for ${id} did not start:\n${log.slice(-2000)}`);
      }
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  return {
    base,
    close: () =>
      new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          killGroup("SIGKILL"); // workerd may outlive wrangler
          return done(undefined);
        }
        child.once("exit", () => {
          killGroup("SIGKILL");
          done(undefined);
        });
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
      }),
  };
}

/** Where the `celld` launch configuration finds celld: CELLD_BIN, else ~/.cache/celld/celld. */
export function celldBin() {
  return process.env.CELLD_BIN ?? join(homedir(), ".cache", "celld", "celld");
}

/** The esbuild binary wrangler depends on. */
function esbuildBin() {
  const wrangler = realpathSync(join(ROOT, "node_modules", "wrangler", "package.json"));
  const pkg = createRequire(wrangler).resolve("esbuild/package.json");
  return join(dirname(pkg), "bin", "esbuild");
}

/** A child process in its own group, stopped as a whole, and whenever this process exits. */
function spawnGroup(bin, args, options) {
  const child = spawn(bin, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const killGroup = (signal) => {
    try {
      process.kill(-(/** @type {number} */ (child.pid)), signal);
    } catch {
      // gone already
    }
  };
  const onExit = () => killGroup("SIGKILL");
  process.once("exit", onExit);
  child.once("exit", () => process.off("exit", onExit));
  let log = "";
  child.stdout?.on("data", (d) => (log += d));
  child.stderr?.on("data", (d) => (log += d));
  return { child, killGroup, log: () => log };
}

/**
 * `celld dev` for one server half; resolves once it answers. celld bundles nothing the way
 * wrangler does, and writes its state (`.celld/`) beside the project, so the project it runs is
 * a folder of this launch's state: the Worker as wrangler bundles it for Cloudflare (`deploy
 * --dry-run`), and a `wrangler.json` naming it, with the source's bindings and migrations and the
 * launch's secret as a var. Removing that folder removes the server half's data.
 */
async function celldDev({ id, dir }, { persistTo, secret }) {
  const bin = celldBin();
  if (!existsSync(bin))
    throw new Error(`celld not found at ${bin}: set CELLD_BIN, or download celld there`);
  const project = join(persistTo, id);
  mkdirSync(project, { recursive: true });
  const wranglerBin = join(ROOT, "node_modules", ".bin", "wrangler");
  const bundled = join(project, "bundle");
  await new Promise((done, failed) => {
    const run = spawnGroup(wranglerBin, ["deploy", "--dry-run", "--outdir", bundled], {
      cwd: dir,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
    });
    run.child.once("exit", (code) =>
      code === 0
        ? done(undefined)
        : failed(
            new Error(`wrangler could not bundle ${id} for celld:\n${run.log().slice(-2000)}`),
          ),
    );
  });
  const source = parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).value;
  const { main: _main, $schema: _schema, ...config } = source;
  writeFileSync(
    join(project, "wrangler.json"),
    JSON.stringify(
      {
        ...config,
        main: "bundle/index.js",
        vars: { ...(config.vars ?? {}), ...(secret ? { LAUNCH_SECRET: secret } : {}) },
      },
      null,
      2,
    ),
  );
  const port = await freePort();
  const { child, killGroup, log } = spawnGroup(bin, ["dev", ".", "--port", String(port)], {
    cwd: project,
    // celld bundles the project with esbuild, which it does not ship: the one wrangler uses.
    env: { ...process.env, CELLD_ESBUILD: process.env.CELLD_ESBUILD ?? esbuildBin() },
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (child.exitCode !== null)
      throw new Error(`celld dev for ${id} exited:\n${log().slice(-2000)}`);
    try {
      await fetch(`${base}/`);
      break;
    } catch {
      if (i > 600) {
        killGroup("SIGKILL");
        throw new Error(`celld dev for ${id} did not start:\n${log().slice(-2000)}`);
      }
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  return {
    base,
    close: () =>
      new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          killGroup("SIGKILL");
          return done(undefined);
        }
        child.once("exit", () => {
          killGroup("SIGKILL");
          done(undefined);
        });
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
      }),
  };
}

/** The dev server that runs one server half, per launch configuration. */
const DEV_SERVERS = { wrangler: wranglerDev, celld: celldDev };

/**
 * Serve the built app in a launch configuration.
 * @param {"browser" | "node" | "wrangler" | "celld"} mode
 * @param {{
 *   port?: number;
 *   data?: string;
 *   peerId?: string;
 *   allowOrigins?: string[];
 *   fragments?: string[];
 *   versions?: Record<string, string>;
 * }} [options]
 */
export async function launch(mode, options = {}) {
  const { port = 0, data, peerId } = options;
  if (mode === "browser") {
    const server = await serveStatic(DIST, port, {
      launch: { fragments: "browser", ...(peerId ? { peerId } : {}) },
    });
    return { mode, url: server.url, close: () => server.close() };
  }
  if (mode === "node") {
    const { createFragmentHost } = await import("@statewalker/cellb/node");
    const host = createFragmentHost({ ...(data ? { data } : {}), ...(peerId ? { peerId } : {}) });
    const allowed = new Set(options.allowOrigins ?? []);
    // What this host offers: every server half, at its manifest's version (or the one `versions`
    // says, for a host offering another one).
    const offered = new Map(
      serverFragments().map(({ id, dir, version }) => [
        id,
        { dir, version: options.versions?.[id] ?? version },
      ]),
    );
    const dirs = new Map([...offered].map(([id, { dir }]) => [id, dir]));
    // The versions each server half can run (statewalker-root#262), and the one it runs: as the
    // last swap left it, kept with the data so a restart runs the version its data was migrated to.
    const versions = new Map(
      serverFragments().map((f) => [
        f.id,
        versionDirs(offered.has(f.id) ? { ...f, ...offered.get(f.id) } : f),
      ]),
    );
    const running = new Map(Object.entries(readVersions(data)));
    const saveVersions = () => {
      if (data === undefined) return;
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, "versions.json"), JSON.stringify(Object.fromEntries(running)));
    };
    for (const [id, version] of running) {
      const dir = versions.get(id)?.get(version);
      if (dir) dirs.set(id, dir);
      else running.delete(id);
    }
    /** What CellB could not apply when it last loaded each server half. */
    const unsupported = new Map();
    const add = async (id) => {
      const added = await host.add(id, /** @type {string} */ (dirs.get(id)));
      unsupported.set(id, added.unsupported);
      if (added.unsupported.length)
        console.warn(`${id}: unsupported: ${added.unsupported.join("; ")}`);
      return added;
    };
    // Removed with its data, a server half comes back empty: the host serves every app fragment,
    // at the version it offers. One at a time per fragment (a second add of the same id would be
    // refused).
    const serial = oneAtATimeRun();
    const removeData = (id) =>
      serial(id, async () => {
        await host.remove(id, { withData: true });
        if (running.delete(id)) saveVersions();
        dirs.set(id, offered.get(id)?.dir);
        await add(id);
      });
    // Another version swapped in, its data kept: removed, then added from that version's folder.
    const swap = (id, version) =>
      serial(id, async () => {
        const dir = versions.get(id)?.get(version);
        if (!dir) throw Object.assign(new Error(`this host does not offer it`), { status: 404 });
        const current = running.get(id) ?? offered.get(id)?.version;
        // A server half this host does not run (never started here, or its data handed over to
        // another host) is left alone: the host that runs it swaps it.
        if (host.state(id) === undefined) return { version, unsupported: [] };
        if (current === version) return { version, unsupported: unsupported.get(id) ?? [] };
        // The running version's migrations have run on the data (CellB applies them as it loads
        // it): a version lacking one of them would run over data migrated past it, which is a
        // rollback after migrations. Refused, whoever asks (a stale page, another device's profile).
        const lacking = lackingRefusal(dirs.get(id), dir, version, current);
        if (lacking) throw lacking;
        const disabled = host.state(id) === "disabled";
        await host.remove(id);
        dirs.set(id, dir);
        running.set(id, version);
        saveVersions();
        const added = await add(id);
        if (disabled) await host.disable(id);
        return { version, unsupported: added.unsupported };
      });
    // What runs from the start, as placement left it (scripts/placement.mjs): the fragments moved
    // here too, not those moved away for good, nor data handed over to another host (it waits,
    // not running, for a confirm or a rollback).
    const record = readPlacementRecord(data);
    const started = [
      ...new Set([...(options.fragments ?? [...offered.keys()]), ...record.arrived]),
    ].filter((id) => offered.has(id) && !record.left.includes(id));
    for (const id of started) {
      if (
        data !== undefined &&
        existsSync(join(data, "fragments", id, ".cellb-handed-over.json"))
      ) {
        console.warn(`${id}: its data here was handed over to another host: not started`);
        continue;
      }
      await add(id);
    }
    // host-jobs (statewalker-root#411): this host runs the scripts fragments ship, as jobs of its
    // task queue, and offers the binding (launch.json) so the kernel installs such fragments.
    let jobs;
    if (host.state("system.tasks") === "enabled") {
      const { createHostJobs } = await import("@statewalker/host-jobs.node");
      jobs = createHostJobs({
        store: await hostQueueStore(host),
        commands: hostJobCommands,
        stateDir: data ? join(data, "host-jobs") : mkdtempSync(join(tmpdir(), "host-jobs-")),
        onError: (error) => console.warn("[host-jobs]", error?.message ?? error),
      });
      await jobs.start();
    }
    const relay = createRelay();
    const bindings = jobs ? ["host-jobs"] : [];
    const server = await serveStatic(DIST, port, {
      launch: {
        fragments: "server",
        // It runs the version of a server half an upgrade or a rollback swaps in (#262).
        versions: true,
        ...(peerId ? { peerId } : {}),
        ...(jobs ? { bindings: ["host-jobs"] } : {}),
      },
      // A WebSocket to a server half (statewalker-root#532), from this app's pages only (an
      // allowed origin's too): the fragment host answers the upgrade, its socket bridged to the
      // page's. 503 for a disabled fragment, 404 for one it does not hold, as for requests.
      upgrade: async (request, raw) => {
        if (!fragmentOf(new URL(request.url).pathname, peerId)) return false;
        const origin = request.headers.get("origin");
        const own = `http://${request.headers.get("host")}`;
        if (
          fromElsewhere(request, allowed) ||
          (origin !== null && origin !== own && !allowed.has(origin))
        )
          return bridgeUpgrade(raw, refusedElsewhere());
        return bridgeUpgrade(raw, await host.fetch(request));
      },
      handle: async (request) => {
        const endpoint = await answerEndpoints(request, { mode, peerId, relay, bindings });
        if (endpoint) return endpoint;
        const { pathname } = new URL(request.url);
        const ours = fragmentOf(pathname, peerId) !== undefined || pathname.startsWith("/_launch/");
        if (!ours) return undefined;
        if (request.method === "OPTIONS") return preflight(request, allowed);
        if (fromElsewhere(request, allowed)) return refusedElsewhere();
        const origin = allowedOrigin(request, allowed);
        const removing = removeDataOf(request);
        if (removing !== undefined)
          return withCors(
            await answerRemoveData(request, removing, (id) => dirs.has(id), removeData, allowed),
            origin,
          );
        const swapping = versionRequestOf(request);
        if (swapping !== undefined)
          return withCors(await answerVersion(request, swapping, swap, allowed), origin);
        const placement = placementOf(request);
        if (placement) {
          if (simplePost(request)) return refusedSimple();
          return withCors(
            await answerPlacement(request, placement, { host, offered, serial, dataDir: data }),
            origin,
          );
        }
        if (!fragmentOf(pathname, peerId)) return undefined;
        if (simplePost(request)) return withCors(refusedSimple(), origin);
        // A page of an origin this host lets in is one of the app's own here: the fragments'
        // DOs, which take only same-origin pages (system.tasks' queue), see it as one.
        let forwarded = request;
        if (origin) {
          const headers = new Headers(request.headers);
          headers.set("sec-fetch-site", "same-origin");
          forwarded = new Request(request, { headers, duplex: "half" });
        }
        return withCors(await host.fetch(forwarded), origin);
      },
    });
    return {
      mode,
      url: server.url,
      host,
      setEnabled: (id, on) => (on ? host.enable(id) : host.disable(id)),
      removeData,
      unsupported: (id) => unsupported.get(id) ?? [],
      async close() {
        relay.close();
        await server.close();
        await jobs?.stop();
        await host.close();
      },
    };
  }
  if (mode === "wrangler" || mode === "celld") {
    const devServer = DEV_SERVERS[mode];
    const workers = new Map();
    // Each server half's state where this launch can delete it ("remove with data"): under
    // `data`, else a folder of the app's own kept across runs (gitignored, as wrangler's default
    // in each fragment's source folder was; that one is no longer read).
    const state =
      data ?? join(ROOT, ".wrangler", mode === "wrangler" ? "launch-state" : "celld-state");
    // Server halves this launch has disabled: answered 503 here, their Worker never reached.
    const disabled = new Set();
    /** What every forwarded request carries, and the Workers take nothing without. */
    const secret = randomUUID();
    const fragments = new Map(serverFragments().map((f) => [f.id, f]));
    // The versions each server half can run (statewalker-root#543), and the one it runs: as the
    // last swap left it, kept with the state so a restart runs the version its data was migrated to.
    const versions = new Map([...fragments.values()].map((f) => [f.id, versionDirs(f)]));
    const running = new Map(Object.entries(readVersions(state)));
    for (const [id, version] of running) if (!versions.get(id)?.has(version)) running.delete(id);
    const saveVersions = () => {
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "versions.json"), JSON.stringify(Object.fromEntries(running)));
    };
    const versionOf = (id) => running.get(id) ?? fragments.get(id)?.version;
    const dirOf = (id) => versions.get(id)?.get(versionOf(id)) ?? fragments.get(id)?.dir;
    const start = async (id, dir = dirOf(id)) =>
      workers.set(id, await devServer({ id, dir }, { persistTo: state, secret }));
    const stop = async (id) => {
      await workers.get(id)?.close();
      workers.delete(id);
    };
    // One at a time per fragment: two at once would each start a dev server on the same state,
    // the first left running unreachable.
    const serial = oneAtATimeRun();
    // Removed with its data, a server half starts again empty, at the version this host offers.
    const removeData = (id) =>
      serial(id, async () => {
        await stop(id);
        rmSync(join(state, id), { recursive: true, force: true });
        if (running.delete(id)) saveVersions();
        await start(id);
      });
    // Another version swapped in, its data kept (statewalker-root#543): its dev server stopped, the
    // migrations the data lacks applied as this runtime allows, and the version started on it.
    const swap = (id, version) =>
      serial(id, async () => {
        const dir = versions.get(id)?.get(version);
        if (!dir) throw Object.assign(new Error(`this host does not offer it`), { status: 404 });
        // A server half this host does not run is left alone.
        if (!workers.has(id)) return { version, unsupported: [] };
        const current = versionOf(id);
        if (current === version) return { version, unsupported: [] };
        const currentDir = dirOf(id);
        const lacking = lackingRefusal(currentDir, dir, version, current);
        if (lacking) throw lacking;
        const known = new Set(migrationTags(currentDir));
        const pending = classMigrations(dir).filter((m) => !known.has(m.tag));
        const allowed = RUNTIME_MIGRATIONS[mode];
        const refused = unsupportedMigrations(pending, allowed);
        if (refused.length)
          throw Object.assign(
            new Error(
              `this host applies ${allowed?.join(", ")} migrations only: ${version} brings ${refused.join(", ")}; it keeps running ${current}`,
            ),
            { status: 409 },
          );
        const plan =
          mode === "wrangler" && pending.length
            ? planWranglerMigrations({
                doDir: join(state, id, "v3", "do"),
                script: wranglerConfig(currentDir)?.name ?? "",
                names: [id],
                migrations: pending,
              })
            : undefined;
        if (plan?.refusal)
          throw Object.assign(new Error(`${plan.refusal}; it keeps running ${current}`), {
            status: 409,
          });
        await stop(id);
        let migrated = false;
        try {
          plan?.apply();
          migrated = pending.length > 0;
          running.set(id, version);
          saveVersions();
          await start(id, dir);
        } catch (error) {
          // Its data untouched, the version it ran starts again; migrated, it stays stopped.
          if (!migrated) {
            running.set(id, current);
            saveVersions();
            await start(id, currentDir).catch(() => {});
          }
          throw error;
        }
        return { version, unsupported: [] };
      });
    const stopWorkers = async () => {
      for (const w of workers.values()) await w.close();
    };
    let server;
    const relay = createRelay();
    try {
      for (const id of fragments.keys()) await start(id);
      server = await serveStatic(DIST, port, {
        launch: {
          fragments: "server",
          // It runs the version of a server half an upgrade or a rollback swaps in (#543), with
          // the class migrations its runtime applies (celld: new SQLite classes only).
          versions: true,
          ...(RUNTIME_MIGRATIONS[mode] ? { classMigrations: RUNTIME_MIGRATIONS[mode] } : {}),
          ...(peerId ? { peerId } : {}),
        },
        handle: async (request) => {
          const endpoint = await answerEndpoints(request, { mode, peerId, relay, bindings: [] });
          if (endpoint) return endpoint;
          const removing = removeDataOf(request);
          if (removing !== undefined)
            return answerRemoveData(request, removing, (id) => fragments.has(id), removeData);
          const swapping = versionRequestOf(request);
          if (swapping !== undefined) return answerVersion(request, swapping, swap);
          const url = new URL(request.url);
          const target = fragmentOf(url.pathname, peerId);
          if (!target) return undefined;
          if (fromElsewhere(request)) return refusedElsewhere();
          if (simplePost(request)) return refusedSimple();
          const worker = workers.get(target.id);
          if (worker && disabled.has(target.id))
            return new Response(`fragment "${target.id}" is disabled`, {
              status: 503,
              headers: { "content-type": "text/plain" },
            });
          if (!worker)
            return new Response(`no fragment "${target.id}" on this host`, {
              status: 404,
              headers: { "content-type": "text/plain" },
            });
          // Hop-by-hop headers are this connection's, not the next one's (fetch refuses some).
          const forwarded = new Headers(request.headers);
          for (const name of HOP_BY_HOP) forwarded.delete(name);
          forwarded.set("x-launch-secret", secret);
          const answer = await fetch(`${worker.base}${target.path}${url.search}`, {
            method: request.method,
            headers: forwarded,
            body: request.body,
            duplex: "half",
            redirect: "manual",
          });
          // fetch has decoded the body already: its encoding and length no longer describe it.
          const headers = new Headers(answer.headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          return new Response(answer.body, {
            status: answer.status,
            statusText: answer.statusText,
            headers,
          });
        },
      });
    } catch (error) {
      await stopWorkers();
      throw error;
    }
    return {
      mode,
      url: server.url,
      /** Each server half's own dev server address (for tests: it answers this server only). */
      workerBases: () => new Map([...workers].map(([id, w]) => [id, w.base])),
      removeData,
      // The launch applies the class migrations itself, or refuses the version (dev-migrations.mjs).
      unsupported: () => [],
      async setEnabled(id, on) {
        if (!fragments.has(id)) throw new Error(`no fragment "${id}" on this host`);
        if (on) disabled.delete(id);
        else disabled.add(id);
      },
      async close() {
        relay.close();
        await server.close();
        await stopWorkers();
      },
    };
  }
  throw new Error(`unknown launch configuration "${mode}": browser, node, wrangler or celld`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode = "browser", ...rest] = process.argv.slice(2);
  const flag = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i < 0 ? undefined : rest[i + 1];
  };
  const app = await launch(/** @type {"browser" | "node" | "wrangler" | "celld"} */ (mode), {
    port: Number(flag("port") ?? process.env.PORT ?? 4173),
    data: flag("data"),
    peerId: flag("peer-id"),
  });
  console.log(`${APP_NAME} (${app.mode}) on ${app.url}`);
  const stop = () => void app.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
