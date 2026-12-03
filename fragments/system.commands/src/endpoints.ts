// The HTTP and MCP endpoints of the bus (statewalker/statewalker-root#260; ADRs
// 2026-11-21-route-table-and-discovery and 2026-11-21-commands-exposures-and-agents in
// statewalker-root). A host answers its own documents (`/.well-known/host.json`, each fragment's
// `.well-known/openapi.json` from its archive) and hands the rest to the shell holding the bus:
//
//   GET  /fragments/.well-known/index.json   the fragments whose commands the caller may call
//   POST /fragments/{id}/<http path>         an `http`-exposed command (`mcp` implies `http`)
//   POST /fragments/{id}/.well-known/mcp     MCP (JSON-RPC over HTTP): the fragment's tools
//   POST /.well-known/mcp                    MCP: every fragment's tools
//
// Every caller there is gated: its capability is `Authorization: Bearer <token>`, and the bus's
// gate (system.security's) decides each call. Fetch API types only: browsers, workers and Node.
import type { CommandBus } from "./bus.js";
import type { CommandEntry, Exposures, Label } from "./catalogue.js";
import { defaultHttpPath } from "./catalogue.js";
import { CommandCallError } from "./errors.js";
import { mcpTools, toolByName } from "./projections.js";

/** What an endpoint path is: answered by the host itself, or by the shell. */
export type EndpointRoute =
  /** `/.well-known/host.json`: the host's description (the host's). */
  | { readonly kind: "host" }
  /** `/fragments/{id}/.well-known/openapi.json`: from the fragment's archive (the host's). */
  | { readonly kind: "openapi"; readonly fragment: string }
  /** `/fragments/.well-known/index.json` (the shell's). */
  | { readonly kind: "index" }
  /** `/.well-known/mcp`, or `/fragments/{id}/.well-known/mcp` (the shell's). */
  | { readonly kind: "mcp"; readonly fragment?: string }
  /** `POST /fragments/{id}/<path>`, an `http`-exposed command's path (the shell's). */
  | { readonly kind: "command"; readonly fragment: string; readonly path: string };

const INDEX = "/fragments/.well-known/index.json";

/**
 * The endpoint a request names, or undefined for any other request (a server half's, a file).
 * `httpPaths(fragment)` gives the paths of a fragment's `http`-exposed commands: the live ones
 * in the shell, its catalogue's on a host (`catalogueHttpPaths`).
 */
export function endpointRoute(
  pathname: string,
  method: string,
  httpPaths: (fragment: string) => Iterable<string> | undefined,
): EndpointRoute | undefined {
  if (pathname === "/.well-known/host.json") return { kind: "host" };
  if (pathname === "/.well-known/mcp") return { kind: "mcp" };
  if (pathname === INDEX) return { kind: "index" };
  const match = /^\/fragments\/([^/]+)(\/.*)$/.exec(pathname);
  if (!match) return undefined;
  let fragment: string;
  try {
    fragment = decodeURIComponent(match[1] as string);
  } catch {
    return undefined;
  }
  const path = match[2] as string;
  if (path === "/.well-known/openapi.json") return { kind: "openapi", fragment };
  if (path === "/.well-known/mcp") return { kind: "mcp", fragment };
  if (method.toUpperCase() !== "POST") return undefined;
  for (const p of httpPaths(fragment) ?? [])
    if (p === path) return { kind: "command", fragment, path };
  return undefined;
}

/** `/peers/<peerId>/<rest>` naming this host (`peerId`) → `/<rest>`; any other path as it is. */
export function ownPath(pathname: string, peerId?: string): string {
  if (peerId === undefined) return pathname;
  const self = `/peers/${encodeURIComponent(peerId)}/`;
  return pathname.startsWith(self) ? pathname.slice(self.length - 1) : pathname;
}

// --- the catalogue --------------------------------------------------------------------------------

/** A fragment as its manifest names it. */
export interface CatalogueFragment {
  readonly id: string;
  readonly version: string;
  readonly name?: string;
}

/**
 * A fragment's OpenAPI 3.1 command catalogue, built from its aspect file's extensions (the
 * archive's `openapi.json`, served as `/fragments/{id}/.well-known/openapi.json`): every
 * `commands` extension, one `POST` each at its `http` path or `/commands/<command-id>`, its
 * operation as declared, its exposures and labels in `x-exposures` and `x-labels` (the format of
 * fragment-build.core's `openApiCatalogue`). Undefined for a fragment without commands.
 */
export function commandCatalogue(
  fragment: CatalogueFragment,
  extensions: readonly { readonly point: string; readonly data?: unknown }[],
): Record<string, unknown> | undefined {
  const paths: Record<string, { post: Record<string, unknown> }> = {};
  for (const extension of extensions) {
    if (extension.point !== "commands") continue;
    const data = extension.data as {
      operation: { operationId: string };
      exposures?: Exposures;
      labels?: Record<string, Label>;
    };
    const path = data.exposures?.http?.path ?? defaultHttpPath(data.operation.operationId);
    if (paths[path]) throw new Error(`${fragment.id}: commands share the catalogue path ${path}`);
    paths[path] = {
      post: {
        ...data.operation,
        ...(data.exposures ? { "x-exposures": data.exposures } : {}),
        ...(data.labels ? { "x-labels": data.labels } : {}),
      },
    };
  }
  if (Object.keys(paths).length === 0) return undefined;
  return {
    openapi: "3.1.0",
    info: { title: fragment.name ?? fragment.id, version: fragment.version },
    "x-fragment": fragment.id,
    paths,
  };
}

/** The paths of a catalogue's `http`-exposed commands (`mcp` implies `http`). */
export function catalogueHttpPaths(catalogue: unknown): string[] {
  const paths = (catalogue as { paths?: Record<string, { post?: Record<string, unknown> }> })
    ?.paths;
  return Object.entries(paths ?? {})
    .filter(([, item]) => {
      const exposures = item?.post?.["x-exposures"] as Exposures | undefined;
      return exposures?.http !== undefined || exposures?.mcp !== undefined;
    })
    .map(([path]) => path);
}

// --- the endpoints --------------------------------------------------------------------------------

/** A fragment the index may list. */
export interface IndexedFragment {
  readonly id: string;
  readonly version: string;
  readonly name?: string;
  readonly description?: string;
}

export interface CommandEndpointsOptions {
  readonly bus: CommandBus;
  /**
   * Whether `capability` may call `entry` (system.security's `mayCall`): what the index and MCP
   * `tools/list` show. Without it they show nothing; calls are still the gate's to decide.
   */
  readonly mayCall?: (capability: string, entry: CommandEntry) => boolean;
  /** The fragments the index may list: the installed ones. */
  readonly fragments?: () => readonly IndexedFragment[];
  /** The locale of the tools' titles and descriptions. */
  readonly locale?: string;
  /** MCP `serverInfo`. */
  readonly server?: { readonly name: string; readonly version: string };
}

export interface CommandEndpoints {
  /**
   * The answer to a request on this host's paths (a `/peers/<self>/…` one read with `ownPath`
   * first), or undefined when it is no endpoint of the shell's (the host's own documents, a
   * server half's path, an unexposed command's).
   */
  answer(request: Request): Promise<Response | undefined>;
}

/** The MCP protocol versions spoken, newest first. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

const unauthorized = () =>
  json(
    { code: "unauthorized", message: "a capability is needed: Authorization: Bearer <token>" },
    401,
    {
      "www-authenticate": 'Bearer realm="statewalker"',
    },
  );

/** The capability a request presents, or undefined. */
function capabilityOf(request: Request): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1];
}

/** The HTTP status of a failed call. */
function statusOf(error: CommandCallError): number {
  switch (error.kind) {
    case "invalid-input":
      return 400;
    case "forbidden":
      return 403;
    case "unknown-command":
      return 404;
    case "declared-error": {
      const status = Number(error.status);
      return Number.isInteger(status) && status >= 400 && status < 600 ? status : 400;
    }
    case "no-handler":
    case "unavailable":
      return 503;
    default:
      return 500;
  }
}

/** The body of a failed call: `{ code, message, data? }`, a declared error's own code. */
function failureBody(error: unknown): Record<string, unknown> {
  if (!(error instanceof CommandCallError))
    return { code: "handler-error", message: (error as Error)?.message ?? String(error) };
  if (error.kind === "declared-error")
    return {
      code: error.code,
      message: (error.cause as Error | undefined)?.message ?? error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    };
  return {
    code: error.kind,
    message: error.message,
    ...(error.issues.length ? { issues: error.issues } : {}),
  };
}

async function readJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const text = await request.text();
  if (text.trim() === "") return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export function createCommandEndpoints(options: CommandEndpointsOptions): CommandEndpoints {
  const { bus, mayCall = () => false, fragments = () => [], locale } = options;
  const server = options.server ?? { name: "statewalker", version: "0.0.0" };

  /** The live commands `capability` may call. */
  const visible = (capability: string) => bus.list().filter((c) => mayCall(capability, c));

  const httpPaths = (fragment: string) =>
    bus
      .list()
      .filter((c) => c.fragment === fragment && c.exposures.http)
      .map((c) => c.exposures.http?.path as string);

  async function callCommand(request: Request, fragment: string, path: string, capability: string) {
    const entry = bus
      .list()
      .find((c) => c.fragment === fragment && c.exposures.http?.path === path);
    if (!entry) return json({ code: "unknown-command", message: `no command at ${path}` }, 404);
    const body = await readJson(request);
    if (!body.ok) return json({ code: "invalid-input", message: "the body is not JSON" }, 400);
    try {
      const output = await bus.call(entry.id, body.value ?? {}, { caller: { capability } });
      return json(output ?? null);
    } catch (error) {
      const status = error instanceof CommandCallError ? statusOf(error) : 500;
      return json(failureBody(error), status);
    }
  }

  function index(capability: string) {
    const commands = visible(capability);
    const listed = fragments().flatMap((f) => {
      const own = commands.filter((c) => c.fragment === f.id);
      if (own.length === 0) return [];
      const base = `/fragments/${encodeURIComponent(f.id)}/.well-known`;
      return [
        {
          id: f.id,
          version: f.version,
          ...(f.name !== undefined ? { name: f.name } : {}),
          ...(f.description !== undefined ? { description: f.description } : {}),
          openapi: `${base}/openapi.json`,
          ...(own.some((c) => c.exposures.mcp) ? { mcp: `${base}/mcp` } : {}),
        },
      ];
    });
    return json({ fragments: listed });
  }

  async function mcpMessage(
    message: unknown,
    capability: string,
    fragment: string | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    const m = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    const isRequest = m !== null && typeof m === "object" && m.id !== undefined && m.id !== null;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const error = (code: number, text: string) => ({
      jsonrpc: "2.0",
      id: isRequest ? m.id : null,
      error: { code, message: text },
    });
    if (m === null || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string")
      return error(-32600, "not a JSON-RPC 2.0 request");
    if (!isRequest) return undefined; // a notification: nothing to answer
    const params = (m.params ?? {}) as Record<string, unknown>;
    switch (m.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        const version = (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(asked)
          ? asked
          : MCP_PROTOCOL_VERSIONS[0];
        return reply({
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: server,
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({
          tools: mcpTools(visible(capability), {
            ...(locale ? { locale } : {}),
            ...(fragment !== undefined ? { fragment } : {}),
          }),
        });
      case "tools/call": {
        const name = params.name;
        const entry = typeof name === "string" ? toolByName(bus.list(), name, "mcp") : undefined;
        if (!entry || (fragment !== undefined && entry.fragment !== fragment))
          return error(-32602, `no tool "${String(name)}" here`);
        try {
          const output = await bus.call(entry.id, params.arguments ?? {}, {
            caller: { capability },
          });
          return reply({
            content: [{ type: "text", text: JSON.stringify(output ?? null) }],
            ...(output !== null && typeof output === "object" && !Array.isArray(output)
              ? { structuredContent: output }
              : {}),
          });
        } catch (failure) {
          return reply({
            content: [{ type: "text", text: JSON.stringify(failureBody(failure)) }],
            isError: true,
          });
        }
      }
      default:
        return error(-32601, `no method "${m.method}"`);
    }
  }

  async function mcp(request: Request, capability: string, fragment: string | undefined) {
    const body = await readJson(request);
    if (!body.ok)
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } }, 400);
    if (Array.isArray(body.value)) {
      const answers = (
        await Promise.all(body.value.map((m) => mcpMessage(m, capability, fragment)))
      ).filter((a) => a !== undefined);
      return answers.length ? json(answers) : new Response(null, { status: 202 });
    }
    const answer = await mcpMessage(body.value, capability, fragment);
    return answer ? json(answer) : new Response(null, { status: 202 });
  }

  return {
    async answer(request) {
      const { pathname } = new URL(request.url);
      const route = endpointRoute(pathname, request.method, httpPaths);
      if (!route || route.kind === "host" || route.kind === "openapi") return undefined;
      if (route.kind === "mcp" && request.method !== "POST")
        return json({ code: "method-not-allowed", message: "MCP takes a POST" }, 405, {
          allow: "POST",
        });
      if (route.kind === "index" && request.method !== "GET")
        return json({ code: "method-not-allowed", message: "the index takes a GET" }, 405, {
          allow: "GET",
        });
      const capability = capabilityOf(request);
      if (capability === undefined) return unauthorized();
      if (route.kind === "index") return index(capability);
      if (route.kind === "mcp") return mcp(request, capability, route.fragment);
      return callCommand(request, route.fragment, route.path, capability);
    },
  };
}

// --- relaying -------------------------------------------------------------------------------------

/** A request as plain data: what a host hands the shell (a message, an event stream). */
export interface RelayedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body?: string;
}

/** A response as plain data: what the shell hands back. */
export interface RelayedResponse {
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: string;
}

/** `request` as plain data (its body read as text: the endpoints take JSON). */
export async function relayedRequest(request: Request): Promise<RelayedRequest> {
  const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
  return {
    method: request.method,
    url: request.url,
    headers: [...request.headers],
    ...(body !== "" ? { body } : {}),
  };
}

export function requestOf(relayed: RelayedRequest): Request {
  return new Request(relayed.url, {
    method: relayed.method,
    headers: relayed.headers.map(([k, v]) => [k, v] as [string, string]),
    ...(relayed.body !== undefined ? { body: relayed.body } : {}),
  });
}

export async function relayedResponse(response: Response): Promise<RelayedResponse> {
  return { status: response.status, headers: [...response.headers], body: await response.text() };
}

export function responseOf(relayed: RelayedResponse): Response {
  const empty = relayed.status === 204 || relayed.status === 202 || relayed.status === 304;
  return new Response(empty && relayed.body === "" ? null : relayed.body, {
    status: relayed.status,
    headers: relayed.headers.map(([k, v]) => [k, v] as [string, string]),
  });
}
