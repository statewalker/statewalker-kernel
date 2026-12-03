// Calls into the Lunora app this fragment's server half runs: Lunora's own client for the view (its
// HTTP and its WebSocket both through the client API, to /fragments/org.statewalker.lunora-todos),
// and plain RPC calls for the commands.
import { servers } from "@statewalker/client.core";
import { LunoraClient } from "lunorash/client";

export const ID = "org.statewalker.lunora-todos";
export const server = servers.of(ID);

/** A Lunora function reference, as `lunora codegen`'s `api` writes them. */
export const ref = (path: string) => ({ __lunoraRef: path });

/** `url` (absolute, under the server half's base) as a path relative to that base. */
function relative(url: string): string {
  if (!url.startsWith(server.base)) throw new Error(`${url} is not under ${server.base}`);
  return url.slice(server.base.length);
}

let client: LunoraClient | undefined;

/** Lunora's client, one per page, its base the fragment's server half without the slash. */
export function lunora(): LunoraClient {
  client ??= new LunoraClient({
    url: server.base.replace(/\/$/, ""),
    fetch: (input, init) => {
      if (input instanceof Request) return server.fetch(relative(input.url), input);
      return server.fetch(relative(String(input)), init);
    },
    WebSocket: server.WebSocket,
    persistence: false,
    queryCache: false,
    crossTabSync: false,
  });
  return client;
}

/** The last command run, as the view shows it. */
export interface LastCall {
  readonly path: string;
  readonly result: unknown;
}
let last: LastCall | undefined;
const listeners = new Set<() => void>();
export const lastCall = {
  get: () => last,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** A command's handler: `path` over POST /_lunora/rpc, answered as `{ result }`. */
export async function call(path: string, input?: Record<string, unknown>) {
  const res = await server.fetch("_lunora/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ functionPath: path, args: input ?? {} }),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (!res.ok) throw new Error(`${path}: ${res.status} ${body.error?.message ?? ""}`.trim());
  last = { path, result: body.result };
  for (const listener of [...listeners]) listener();
  return { result: body.result };
}
