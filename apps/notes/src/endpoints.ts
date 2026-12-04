// The shell's side of the HTTP and MCP endpoints (statewalker/statewalker-root#260). Commands'
// handlers run in this page and system.security's key lives here, so the host hands this page
// what depends on the caller: the fragment index, `http`-exposed commands and MCP
// (`platform.endpoints`, system.commands' `createCommandEndpoints`). The host answers its own
// documents (`/.well-known/host.json`, each fragment's `.well-known/openapi.json`) itself.
//
// How a request reaches the page depends on the launch configuration:
//
//   browser   the ServiceWorker (src/fragments-sw.ts) posts it to a page that said it serves
//             endpoints, with a port for the answer;
//   server    the page holds an event stream from its server (`GET _launch/endpoints`, an
//             EventSource that reconnects by itself) and posts each answer to
//             `_launch/endpoints/<id>` (scripts/launch.mjs).
import {
  type CommandEndpoints,
  ownPath,
  type RelayedRequest,
  type RelayedResponse,
  relayedResponse,
  requestOf,
} from "@statewalker/system.commands";

declare global {
  interface Window {
    /** The page answering the host's relayed endpoint requests, once it serves them. */
    endpointsServed?: { readonly connected: () => Promise<void>; readonly close: () => void };
  }
}

/** The messages between the ServiceWorker and the pages. */
export const ENDPOINTS_READY = "platform:endpoints:ready";
export const ENDPOINTS_ASK = "platform:endpoints:ask";
export const ENDPOINT_REQUEST = "platform:endpoints:request";

/**
 * The answer to a relayed request: its path read relative to the app's base, a `/peers/<self>/…`
 * path as the plain one; a request that is no endpoint of the shell's answers 404.
 */
export function answerRelayed(
  endpoints: CommandEndpoints,
  base: URL,
  peerId?: string,
): (relayed: RelayedRequest) => Promise<RelayedResponse> {
  const prefix = base.pathname.replace(/\/$/, "");
  return async (relayed) => {
    try {
      const url = new URL(relayed.url);
      const path = url.pathname.startsWith(`${prefix}/`)
        ? url.pathname.slice(prefix.length)
        : url.pathname;
      url.pathname = ownPath(path, peerId);
      const answer = await endpoints.answer(requestOf({ ...relayed, url: url.href }));
      return answer
        ? await relayedResponse(answer)
        : {
            status: 404,
            headers: [["content-type", "text/plain"]],
            body: `${url.pathname} is no endpoint here`,
          };
    } catch (error) {
      return {
        status: 500,
        headers: [["content-type", "text/plain"]],
        body: `the shell failed to answer: ${(error as Error)?.message ?? error}`,
      };
    }
  };
}

/**
 * Serve the ServiceWorker's relayed requests (launch configuration `browser`). `connected()`
 * settles once the ServiceWorker has taken this page as one that answers.
 */
export function serveOverServiceWorker(
  answer: (relayed: RelayedRequest) => Promise<RelayedResponse>,
): { readonly connected: () => Promise<void>; readonly close: () => void } {
  const container = navigator.serviceWorker;
  let last: Promise<void> = Promise.resolve();
  const announce = () => {
    last = (async () => {
      const registration = await container.ready;
      const channel = new MessageChannel();
      const acked = new Promise<void>((resolve) => {
        channel.port1.onmessage = () => resolve();
      });
      registration.active?.postMessage({ type: ENDPOINTS_READY }, [channel.port2]);
      await acked;
    })();
    return last;
  };
  const onMessage = (event: MessageEvent) => {
    const m = event.data as { type?: string; request?: RelayedRequest } | null;
    if (m?.type === ENDPOINTS_ASK) void announce();
    if (m?.type !== ENDPOINT_REQUEST || !m.request) return;
    const port = event.ports[0];
    void answer(m.request).then((response) => port?.postMessage(response));
  };
  const onController = () => void announce();
  container.addEventListener("message", onMessage);
  container.startMessages();
  container.addEventListener("controllerchange", onController);
  void announce();
  return {
    connected: () => last,
    close: () => {
      container.removeEventListener("message", onMessage);
      container.removeEventListener("controllerchange", onController);
    },
  };
}

/**
 * Serve the requests the page's server relays (launch configurations `node`, `wrangler` and
 * `celld`): an event stream of `{ id, request }` and of pings `{ id, ping }`, each event
 * acknowledged on receipt and each answer posted back (scripts/relay.mjs). Returns the disposer.
 */
export function serveOverLaunchServer(
  base: URL,
  answer: (relayed: RelayedRequest) => Promise<RelayedResponse>,
): { readonly connected: () => Promise<void>; readonly close: () => void } {
  const source = new EventSource(new URL("_launch/endpoints", base));
  let opened: () => void = () => {};
  const open = new Promise<void>((resolve) => {
    opened = resolve;
  });
  source.addEventListener("open", () => opened());
  const post = (path: string, body: unknown) =>
    fetch(new URL(`_launch/endpoints/${path}`, base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  source.addEventListener("message", (event) => {
    const { id, request } = JSON.parse(event.data) as {
      id: string;
      ping?: true;
      request?: RelayedRequest;
    };
    // Every event acknowledged as it arrives (statewalker-platform#134): the server drops a page
    // that stops acknowledging its pings, and does not send again a request this page received.
    void post(`${encodeURIComponent(id)}/received`, {}).catch(() => {});
    if (!request) return;
    void answer(request).then((response) => post(encodeURIComponent(id), response));
  });
  return { connected: () => open, close: () => source.close() };
}
