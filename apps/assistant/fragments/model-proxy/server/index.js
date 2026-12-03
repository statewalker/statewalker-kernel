// The server half of the model-proxy fragment (statewalker/statewalker-root#272): its fragment DO
// is the model proxy (./proxy.js says what it answers). It keeps no state: the key and the
// endpoint come from its env bindings, given by the host from the user's vault.
//
// The fragment hosts route `/fragments/org.statewalker.model-proxy/<path>` to the object at
// `idFromName("org.statewalker.model-proxy")`; the Worker's own fetch does the same under
// `wrangler dev`.
import { DurableObject } from "cloudflare:workers";
import { proxyStep } from "./proxy.js";

const ID = "org.statewalker.model-proxy";
const PREFIX = `/fragments/${ID}`;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

export class ModelProxyFragment extends DurableObject {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/next") return proxyStep(request, this.env);
    return json({ error: "not found" }, 404);
  }
}

/**
 * Under `wrangler dev`, the launch server alone may reach this Worker: it sends the secret it
 * gave the Worker as `LAUNCH_SECRET`. The fragment hosts route to the DO directly.
 */
function fromLaunch(request, env) {
  const secret = env.LAUNCH_SECRET;
  return !secret || request.headers.get("x-launch-secret") === secret;
}

export default {
  /** `/fragments/org.statewalker.model-proxy/<path>` → the fragment DO at `/<path>` (wrangler dev). */
  async fetch(request, env) {
    if (!fromLaunch(request, env))
      return json({ error: "this Worker answers only its launch server" }, 403);
    const url = new URL(request.url);
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`))
      return json({ error: "not found" }, 404);
    const forwarded = new URL(url.pathname.slice(PREFIX.length) || "/", url);
    forwarded.search = url.search;
    const inner = new Request(forwarded, request);
    inner.headers.delete("x-launch-secret");
    return env.FRAGMENT.getByName(ID).fetch(inner);
  },
};
