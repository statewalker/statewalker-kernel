/** A fragment host's answer to an upgrade, bridged to the page's socket (ws-bridge.mjs). */
export function bridgeUpgrade(
  raw: {
    readonly request: import("node:http").IncomingMessage;
    readonly socket: import("node:stream").Duplex;
    readonly head: Buffer;
  },
  response: {
    readonly status: number;
    readonly headers: Headers;
    readonly webSocket?: unknown;
    text?(): Promise<string>;
  },
): Promise<boolean>;

/** A page's upgrade bridged to a WebSocket opened to a server half's dev server (ws-bridge.mjs). */
export function bridgeToUpstream(
  raw: {
    readonly request: import("node:http").IncomingMessage;
    readonly socket: import("node:stream").Duplex;
    readonly head: Buffer;
  },
  url: string,
  options?: { readonly headers?: Record<string, string> },
): Promise<boolean>;
