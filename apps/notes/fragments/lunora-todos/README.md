# lunora-todos

[Lunora](https://github.com/anolilab/lunora)'s `examples/todo-app` (alpha, pinned:
`lunorash` `1.0.0-alpha.483`, `@lunora/react` `1.0.0-alpha.308`) as a fragment of apps/notes: a
prototype for statewalker/statewalker-root#532 (research: `subjects/platform/research/lunora.md` in
statewalker-root). Not in the baseline: the user installs it from the catalog. Lunora is a
dependency of apps/notes only, never of a published package.

- `lunora/` and `lunora.config.ts`: the Lunora app (schema and procedures, copied from Lunora;
  `NOTICE`), built for Lunora's `celld` target. `package.json` is read only by `lunora codegen`.
- `wrangler.jsonc` and `server/index.js`: the server half. `FRAGMENT`, the fragment DO, runs
  Lunora's Worker handler (`createWorker`) for every request, WebSocket upgrades included; Lunora's
  own `ShardDO` keeps the todos and the live subscriptions.
- `generate.mjs`: after `lunora codegen`, writes `fragment.jsonc`, `fragment.client.jsonc` (the
  Todos view, its activity bar entry, one command per Lunora procedure from
  `lunora/_generated/openapi.json`) and `client/procedures.gen.ts` (the commands' handlers, each a
  `POST /_lunora/rpc`). apps/notes' build runs both; the generated files are committed and a build
  leaves them unchanged.
- `client/`: the Todos view, rendered with `@lunora/react` and a `LunoraClient` whose base is
  `/fragments/org.statewalker.lunora-todos`, its HTTP through the client API's `servers.of(id).fetch`
  and its WebSocket through `servers.of(id).WebSocket`.

The fragment contract did not change. The client API gained `ClientServer.WebSocket` and the host's
optional `ClientServersHost.connect` (additive). Sockets reach the server half under the `browser`
launch (the router ServiceWorker hands them to the shard pool), `node` (the app's server bridges
the upgrade to CellB's fragment host), and `wrangler` and `celld` (the app's server opens a socket
to the Worker's dev server with the launch's secret and bridges it,
statewalker/statewalker-platform#121).
