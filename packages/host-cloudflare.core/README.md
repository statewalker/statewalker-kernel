# @statewalker/host-cloudflare.core

## What it is

The Cloudflare host of the fragment platform (statewalker-root#266). On Cloudflare there is no fragment host process: each fragment's server half is one deployed Worker, and the fragment's lifecycle is a deploy through the Cloudflare API. The package is private and runs anywhere `fetch`, `FormData` and `Blob` exist.

- **Worker name:** the fragment id with dots turned into hyphens (`workerNameOf` from kernel.core): `org.statewalker.notes-export` deploys as `org-statewalker-notes-export`. A `wrangler.jsonc` naming another Worker is refused.
- **Account token:** read from the vault on every call (a `SecretScope`, under `CLOUDFLARE_API_TOKEN` by default), sent only in the `Authorization` header. It is never logged, kept, or put in an error. A locked vault's error is passed on and nothing is deployed.
- **Secrets:** the fragment's declared secrets that have a value (`profile.secrets.bindings(id)`, statewalker-root#265) are uploaded with each deploy as `secret_text` bindings, that is, as the Worker's Cloudflare secrets. A secret cleared in the vault is gone from Cloudflare after the next deploy. A secret named like another binding of the Worker is refused.

## Why it exists

The spec (statewalker-root#215, user story 60) and the ADR `2026-11-21-fragment-host-and-routing` place each fragment on Cloudflare in its own Worker, deployed through the API with an account token from the vault. The lifecycle follows the ADR `2026-11-20-fragment-lifecycle`: a plain removal keeps the fragment's data.

## How to use

```ts
import { createCloudflareHost } from "@statewalker/host-cloudflare.core";

const cloudflare = createCloudflareHost({
  accountId: "0123abcd…",
  token: vault.secrets("system.fragments"), // holds CLOUDFLARE_API_TOKEN
  secrets: profile.secrets,                  // the fragments' declared secrets
});

const worker = {
  id: "org.statewalker.notes-export",
  version: "1.0.0",
  config: parseJsonc(wranglerJsonc),          // the fragment's wrangler.jsonc
  modules: { "server/index.js": bundledCode }, // ES modules; config.main among them
};
await cloudflare.install(worker);              // PUT the script (all migrations), route on
await cloudflare.upgrade({ ...worker, version: "1.1.0", config: next }); // new migrations only
await cloudflare.disable(worker.id);           // route off, Worker and data kept
await cloudflare.remove(worker.id);            // the same: data kept; install again finds it
await cloudflare.remove(worker.id, { withData: true }); // DELETE ?force=true: its DOs go too
```

The calls, on `https://api.cloudflare.com/client/v4/accounts/{account}/workers/scripts`:

| Operation | Calls |
| --- | --- |
| `install` | `GET` (the list: is the Worker there, at which `migration_tag`), `GET /{name}/subdomain` if it is, `PUT /{name}` (multipart: `metadata` and the modules as `application/javascript+module`), `POST /{name}/subdomain` `{ enabled: true }`. Refused when the Worker is there and routed; a Worker removed with its data kept is redeployed from its tag. |
| `upgrade` | `GET`, `PUT /{name}` with `migrations: { old_tag, new_tag, steps }` holding only the migrations after the deployed tag (none when none are new). Refused when the Worker is not there, or its tag is not in the new `wrangler.jsonc`. |
| `disable`, `remove` | `POST /{name}/subdomain` `{ enabled: false }` |
| `enable` | `POST /{name}/subdomain` `{ enabled: true }` |
| `remove(id, { withData: true })` | `DELETE /{name}?force=true`, which also deletes the Durable Object namespaces the Worker implements |
| `state` | `GET`, then `GET /{name}/subdomain`: `absent`, `enabled` or `disabled` |

The upload's metadata holds `main_module`, `compatibility_date`, `compatibility_flags`, the bindings (`durable_object_namespace` for each DO binding, `plain_text` for each of `vars`, `secret_text` for each secret) and the tags `statewalker-fragment` and `version-<version>`.

Not covered yet: bundling a server half into ES modules (the caller passes them), routes other than workers.dev, and service bindings between fragments. The tests (`tests/cloudflare-host.test.ts`) run against an in-memory Cloudflare API; nothing is deployed in CI.

| Export | Provides |
| --- | --- |
| `createCloudflareHost(options)` → `CloudflareHost` | `workerName`, `install`, `upgrade`, `remove`, `enable`, `disable`, `state`. Options: `accountId`, `token`, and optionally `tokenName`, `secrets`, `fetch`, `apiBase`, `log` (progress lines, never a token or secret value). |
| `FragmentWorker`, `WranglerConfig`, `WranglerMigration` | What a deploy takes. |
| `CloudflareHostError` | A deploy refused before the API: `code` is `invalid-account`, `invalid-id`, `worker-name`, `no-main-module`, `no-token`, `already-installed`, `not-installed`, `unknown-migration-tag` or `binding-conflict`. |
| `CloudflareApiError` | The API answered an error: `status`, and its `errors` (`{ code, message }`). |
