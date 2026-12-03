/// <reference lib="webworker" />
// The app's ServiceWorker for the launch configuration `browser` (statewalker/statewalker-root#259):
// CellB's router. `<scope>fragments/{id}/…` (and `<scope>peers/<self>/fragments/{id}/…`) go to the
// pool of shard workers the tabs run (src/fragment-servers.ts); every other request is left to the
// network. It answers 404 for a fragment no tab knows and 503 for a disabled one itself.
//
// Before the router, discovery and the endpoints (statewalker/statewalker-root#260), each also
// under `<scope>peers/<self>/`:
//   - `.well-known/host.json`: CellB's description of this browser host, and the platform's;
//   - `fragments/{id}/.well-known/openapi.json`: the archive's catalogue, no shard woken;
//   - `fragments/.well-known/index.json`, `http`-exposed command paths, `fragments/{id}/.well-known/mcp`
//     and `.well-known/mcp`: posted to a page serving endpoints (src/endpoints.ts), which answers
//     from the bus. With none open, 503.
import { hostDescription } from "@statewalker/cellb";
import { installProjectRouter } from "@statewalker/cellb/tabs";
import {
  catalogueHttpPaths,
  endpointRoute,
  ownPath,
  type RelayedResponse,
  relayedRequest,
  responseOf,
} from "@statewalker/system.commands";
import platform from "../platform.json" with { type: "json" };
import { ENDPOINT_REQUEST, ENDPOINTS_ASK, ENDPOINTS_READY } from "./endpoints.js";

declare const self: ServiceWorkerGlobalScope;
self.addEventListener("install", () => void self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const basePath = new URL(".", self.location.href).pathname;

// The router's fetch listeners, taken instead of added: this worker's own listener hands them
// every request it does not answer itself.
type FetchListener = (event: FetchEvent) => void;
const routerFetch: FetchListener[] = [];
const scope = {
  get location() {
    return self.location;
  },
  get clients() {
    return self.clients;
  },
  skipWaiting: () => self.skipWaiting(),
  addEventListener(type: string, listener: EventListener, options?: AddEventListenerOptions) {
    if (type === "fetch") routerFetch.push(listener as unknown as FetchListener);
    else self.addEventListener(type, listener, options);
  },
  removeEventListener(type: string, listener: EventListener, options?: EventListenerOptions) {
    self.removeEventListener(type, listener, options);
  },
};
installProjectRouter(scope as unknown as ServiceWorkerGlobalScope, { basePath });

/** The router's answer to `request` (the network's, when the router leaves it). */
function viaRouter(event: FetchEvent, request: Request): Promise<Response> {
  return new Promise<Response>((resolve) => {
    let answered = false;
    const routed = {
      request,
      clientId: event.clientId,
      resultingClientId: event.resultingClientId,
      respondWith(answer: Response | PromiseLike<Response>) {
        answered = true;
        resolve(answer);
      },
      waitUntil: (promise: Promise<unknown>) => event.waitUntil(promise),
    } as unknown as FetchEvent;
    for (const listener of routerFetch) listener(routed);
    if (!answered) resolve(fetch(request));
  });
}

const text = (status: number, body: string) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const json = (body: unknown) =>
  new Response(JSON.stringify(body, null, 2), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/** This origin's peer id, as launch.json says. */
let peer: Promise<string | undefined> | undefined;
const peerId = () =>
  (peer ??= fetch(new URL("launch.json", self.location.href))
    .then((r) => (r.ok ? r.json() : {}))
    .then((l: { peerId?: string }) => l.peerId)
    .catch(() => undefined));

/** A fragment's catalogue from its archive, or undefined (no such archive, no commands). */
async function catalogue(id: string): Promise<unknown> {
  const response = await fetch(
    new URL(`archives/${encodeURIComponent(id)}/openapi.json`, self.location.href),
    { cache: "no-store" },
  );
  return response.ok ? response.json() : undefined;
}

// --- the pages that answer endpoint requests ------------------------------------------------------

const serving = new Set<string>();
let waiters: (() => void)[] = [];

self.addEventListener("message", (event) => {
  if ((event.data as { type?: string } | null)?.type !== ENDPOINTS_READY) return;
  const id = (event.source as Client | null)?.id;
  if (id) serving.add(id);
  event.ports[0]?.postMessage({ ok: true });
  const waiting = waiters;
  waiters = [];
  for (const w of waiting) w();
});

/** A live page serving endpoints; after a restart (none known) the pages are asked again. */
async function servingPage(): Promise<Client | undefined> {
  const live = async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const id of [...serving]) if (!clients.some((c) => c.id === id)) serving.delete(id);
    return clients.find((c) => serving.has(c.id));
  };
  const found = await live();
  if (found) return found;
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const heard = new Promise<void>((resolve) => waiters.push(resolve));
  for (const c of clients) c.postMessage({ type: ENDPOINTS_ASK });
  await Promise.race([heard, new Promise((r) => setTimeout(r, 1_000))]);
  return live();
}

const RELAY_TIMEOUT = 30_000;

/** The answer of a page serving endpoints to `request`. */
async function relay(request: Request): Promise<Response> {
  const page = await servingPage();
  if (!page) return text(503, "no page of the app is open to answer this request");
  const relayed = await relayedRequest(request);
  const channel = new MessageChannel();
  const answer = new Promise<RelayedResponse | undefined>((resolve) => {
    channel.port1.onmessage = (event) => resolve(event.data as RelayedResponse);
    setTimeout(() => resolve(undefined), RELAY_TIMEOUT);
  });
  page.postMessage({ type: ENDPOINT_REQUEST, request: relayed }, [channel.port2]);
  const response = await answer;
  return response ? responseOf(response) : text(504, "the page did not answer in time");
}

// --- the host's own documents ---------------------------------------------------------------------

async function hostJson(): Promise<Response> {
  const description = await hostDescription({
    runtime: "cellb-browser",
    // The shard pool loads modules; its projects get no AI, containers or outside services.
    host: { loadModules: true },
  });
  return json({ ...description, platform: { version: platform.version, bindings: [] } });
}

async function openapi(id: string): Promise<Response> {
  const found = await catalogue(id);
  return found ? json(found) : text(404, `no catalogue for fragment "${id}" on this host`);
}

/**
 * The answer to a request this worker owns, or undefined for the router's: `path` is the
 * request's path under the scope, a `/peers/<self>/…` one read as the plain one.
 */
async function answer(request: Request, path: string): Promise<Response | undefined> {
  const route = endpointRoute(path, request.method, () => []);
  if (route?.kind === "host") return hostJson();
  if (route?.kind === "openapi") return openapi(route.fragment);
  if (route?.kind === "index" || route?.kind === "mcp") return relay(request);
  // A POST under a fragment: an `http`-exposed command, as its catalogue says, or the server half's.
  const match = /^\/fragments\/([^/]+)\//.exec(path);
  if (!match || request.method !== "POST") return undefined;
  let id: string;
  try {
    id = decodeURIComponent(match[1] as string);
  } catch {
    return undefined;
  }
  const paths = catalogueHttpPaths(await catalogue(id).catch(() => undefined));
  const command = endpointRoute(path, request.method, (f) => (f === id ? paths : undefined));
  return command?.kind === "command" ? relay(request) : undefined;
}

/** Whether a path under the scope may be this worker's (decided for sure in `answer`). */
const mayBeOurs = (path: string, method: string) =>
  path.startsWith("/peers/") ||
  path.includes("/.well-known/") ||
  (method === "POST" && path.startsWith("/fragments/"));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  const local =
    url.origin === self.location.origin && url.pathname.startsWith(basePath)
      ? `/${url.pathname.slice(basePath.length)}`
      : undefined;
  if (local === undefined || request.mode === "navigate" || !mayBeOurs(local, request.method)) {
    for (const listener of routerFetch) listener(event);
    return;
  }
  event.respondWith(
    (async () => {
      const path = ownPath(local, await peerId());
      if (path.startsWith("/peers/")) return viaRouter(event, request); // another peer's
      return (await answer(request, path)) ?? viaRouter(event, request);
    })(),
  );
});
