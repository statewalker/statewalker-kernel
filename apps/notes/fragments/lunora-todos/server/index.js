// The server half of lunora-todos (statewalker/statewalker-root#532): Lunora's todo-app, unchanged,
// behind the fragment DO the fragment hosts route to (ADR fragment-host-and-routing, decision 2).
//
// The fragment hosts send `/fragments/org.statewalker.lunora-todos/<path>` to the object at
// `idFromName("org.statewalker.lunora-todos")` with the path `/<path>`, so Lunora's Worker handler
// sees its own paths (`/_lunora/rpc`, `/_lunora/ws`). It routes them to `ShardDO`, Lunora's own DO,
// which keeps the todos in SQLite and the live subscriptions as hibernatable WebSockets. Under
// `wrangler dev` and `celld dev` the Worker's own fetch strips the prefix the same way.
import { DurableObject } from "cloudflare:workers";
import { createWorker } from "lunorash/runtime";
import { createShardDO } from "../lunora/_generated/shard.js";

const ID = "org.statewalker.lunora-todos";
const PREFIX = `/fragments/${ID}`;

export const ShardDO = createShardDO();

/** Lunora's Worker handler, one per isolate, as Lunora's own entry keeps it. */
let lunora;
const handler = (env) => {
  lunora ??= createWorker({ shardDO: env.SHARD });
  return lunora;
};

export class LunoraFragment extends DurableObject {
  fetch(request) {
    return handler(this.env).fetch(request, this.env, this.ctx);
  }
}

/**
 * Under `wrangler dev` and `celld dev` the Worker answers only its launch server, which carries the
 * launch's secret (statewalker/statewalker-kernel#78), as notes-export's does.
 */
function fromLaunch(request, env) {
  const secret = env.LAUNCH_SECRET;
  return !secret || request.headers.get("x-launch-secret") === secret;
}

export default {
  /** `/fragments/org.statewalker.lunora-todos/<path>` → the fragment DO at `/<path>`. */
  async fetch(request, env) {
    if (!fromLaunch(request, env))
      return new Response("this Worker answers only its launch server", { status: 403 });
    const url = new URL(request.url);
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`))
      return new Response("not found", { status: 404 });
    const forwarded = new URL(url.pathname.slice(PREFIX.length) || "/", url);
    forwarded.search = url.search;
    const inner = new Request(forwarded, request);
    inner.headers.delete("x-launch-secret");
    return env.FRAGMENT.getByName(ID).fetch(inner);
  },
};
