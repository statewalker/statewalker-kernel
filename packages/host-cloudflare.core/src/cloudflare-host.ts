// The Cloudflare host (statewalker-root#266): each fragment's server half is one deployed Worker,
// named after the fragment id (`workerNameOf`), and its lifecycle is a deploy through the
// Cloudflare API. The account token comes from the vault on every call and is never logged; the
// fragment's declared secrets that have a value become the Worker's Cloudflare secrets
// (`secret_text` bindings) on every deploy, so Cloudflare holds exactly what the vault holds.
//
// Lifecycle, following the fragment-lifecycle ADR (data kept on removal):
//   install   PUT the script (all its migrations), then turn its workers.dev route on.
//             A Worker removed with its data kept is redeployed in place and finds that data.
//   upgrade   PUT the script with only the migrations after its deployed tag (`old_tag`).
//   disable   turn the route off: the Worker and its Durable Objects stay.
//   remove    disable (data kept), or with `withData` DELETE the script with `force`, which
//             deletes the Durable Object namespaces it implements.
import { isFragmentId, workerNameOf } from "@statewalker/kernel.core";

/** Where the account token is read from: a vault scope (`vault.secrets(namespace)`). */
export interface TokenSource {
  /** The value, `undefined` when none; a locked vault throws (passed on unchanged). */
  get(name: string): Promise<string | undefined>;
}

/** The fragments' declared secrets with a value, by name (system.profile's `profile.secrets`). */
export interface SecretBindings {
  bindings(fragment: string): Promise<Record<string, string>>;
}

/** One Durable Object class migration, as `wrangler.jsonc` declares it. */
export interface WranglerMigration {
  readonly tag: string;
  readonly new_classes?: readonly string[];
  readonly new_sqlite_classes?: readonly string[];
  readonly renamed_classes?: readonly { readonly from: string; readonly to: string }[];
  readonly deleted_classes?: readonly string[];
  readonly transferred_classes?: readonly {
    readonly from: string;
    readonly from_script: string;
    readonly to: string;
  }[];
}

/** The parts of a fragment's `wrangler.jsonc` a deploy uses. */
export interface WranglerConfig {
  readonly name?: string;
  readonly main: string;
  readonly compatibility_date?: string;
  readonly compatibility_flags?: readonly string[];
  readonly vars?: Readonly<Record<string, string>>;
  readonly durable_objects?: {
    readonly bindings?: readonly { readonly name: string; readonly class_name: string }[];
  };
  readonly migrations?: readonly WranglerMigration[];
}

/** A fragment's server half, ready to deploy: its config and its bundled ES modules. */
export interface FragmentWorker {
  readonly id: string;
  readonly version: string;
  readonly config: WranglerConfig;
  /** ES modules by path (`server/index.js`); `config.main` must be one of them. */
  readonly modules: Readonly<Record<string, string | Uint8Array | Blob>>;
}

export interface DeployResult {
  readonly worker: string;
  /** The Durable Object migration tag deployed, if any. */
  readonly migrationTag?: string;
}

export type WorkerState = "absent" | "enabled" | "disabled";

export interface CloudflareHost {
  /** The Worker name of a fragment: its id with dots turned into hyphens. */
  workerName(id: string): string;
  /** Deploy a fragment's Worker and route it; a Worker removed with its data kept is redeployed. */
  install(worker: FragmentWorker): Promise<DeployResult>;
  /** Deploy a new version of an installed fragment's Worker, applying its new migrations. */
  upgrade(worker: FragmentWorker): Promise<DeployResult>;
  /** Without `withData`, the Worker is only disabled (its data kept); with it, deleted. */
  remove(id: string, options?: { readonly withData?: boolean }): Promise<void>;
  enable(id: string): Promise<void>;
  disable(id: string): Promise<void>;
  state(id: string): Promise<WorkerState>;
}

export interface CloudflareHostOptions {
  readonly accountId: string;
  /** The vault scope holding the account token (e.g. `vault.secrets("system.fragments")`). */
  readonly token: TokenSource;
  /** The token's name in that scope: `CLOUDFLARE_API_TOKEN` by default. */
  readonly tokenName?: string;
  /** The fragments' secrets; without it, Workers get none. */
  readonly secrets?: SecretBindings;
  readonly fetch?: typeof fetch;
  /** `https://api.cloudflare.com/client/v4` by default. */
  readonly apiBase?: string;
  /** Progress lines (Worker names, versions, tags): never the token nor a secret's value. */
  readonly log?: (...args: unknown[]) => void;
}

export type CloudflareHostErrorCode =
  | "invalid-account"
  | "invalid-id"
  | "worker-name"
  | "no-main-module"
  | "no-token"
  | "already-installed"
  | "not-installed"
  | "unknown-migration-tag"
  | "binding-conflict";

/** A deploy refused before or without reaching the API. */
export class CloudflareHostError extends Error {
  readonly code: CloudflareHostErrorCode;
  constructor(code: CloudflareHostErrorCode, message: string) {
    super(message);
    this.name = "CloudflareHostError";
    this.code = code;
  }
}

/** The Cloudflare API answered an error (its envelope's `errors`); never carries the token. */
export class CloudflareApiError extends Error {
  readonly status: number;
  readonly errors: readonly { readonly code: number; readonly message: string }[];
  constructor(
    request: string,
    status: number,
    errors: readonly { readonly code: number; readonly message: string }[],
  ) {
    const detail = errors.map((e) => `${e.code}: ${e.message}`).join("; ") || "no details";
    super(`Cloudflare API ${request} failed (${status}): ${detail}`);
    this.name = "CloudflareApiError";
    this.status = status;
    this.errors = errors;
  }
}

const ACCOUNT_ID = /^[A-Za-z0-9]{1,64}$/;
const DEFAULT_API = "https://api.cloudflare.com/client/v4";
const MODULE_TYPE = "application/javascript+module";
const FRAGMENT_TAG = "statewalker-fragment";

type Binding =
  | { type: "durable_object_namespace"; name: string; class_name: string }
  | { type: "plain_text"; name: string; text: string }
  | { type: "secret_text"; name: string; text: string };

function migrationStep(m: WranglerMigration): Record<string, unknown> {
  const { tag: _tag, ...step } = m;
  return step;
}

/** A Cloudflare tag: lowercase letters, digits and hyphens. */
function versionTag(version: string): string {
  return `version-${version.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
}

export function createCloudflareHost(options: CloudflareHostOptions): CloudflareHost {
  if (!ACCOUNT_ID.test(options.accountId))
    throw new CloudflareHostError("invalid-account", "The Cloudflare account id is not valid");
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const tokenName = options.tokenName ?? "CLOUDFLARE_API_TOKEN";
  const scripts = `${(options.apiBase ?? DEFAULT_API).replace(/\/+$/, "")}/accounts/${options.accountId}/workers/scripts`;
  const log = options.log ?? (() => {});

  function nameOf(id: string): string {
    if (!isFragmentId(id))
      throw new CloudflareHostError("invalid-id", `${JSON.stringify(id)} is not a fragment id`);
    return workerNameOf(id);
  }

  async function token(): Promise<string> {
    const value = await options.token.get(tokenName);
    if (!value)
      throw new CloudflareHostError(
        "no-token",
        `No Cloudflare account token in the vault (${tokenName})`,
      );
    return value;
  }

  async function call<T>(
    method: string,
    path: string,
    body?: FormData | Record<string, unknown>,
  ): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${await token()}` };
    let payload: FormData | string | undefined;
    if (body instanceof FormData) payload = body;
    else if (body) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const request = `${method} ${path || "/"}`;
    const response = await fetchImpl(`${scripts}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    });
    let envelope: { success?: boolean; errors?: { code: number; message: string }[]; result?: T };
    try {
      envelope = (await response.json()) as typeof envelope;
    } catch {
      envelope = {};
    }
    if (!response.ok || envelope.success === false) {
      const errors = (envelope.errors ?? []).map((e) => ({
        code: Number(e.code),
        message: String(e.message),
      }));
      throw new CloudflareApiError(request, response.status, errors);
    }
    return envelope.result as T;
  }

  async function deployed(name: string): Promise<{ migration_tag?: string } | undefined> {
    const list = await call<{ id: string; migration_tag?: string }[]>("GET", "");
    return (list ?? []).find((s) => s.id === name);
  }

  async function routed(name: string): Promise<boolean> {
    const r = await call<{ enabled?: boolean }>("GET", `/${name}/subdomain`);
    return r?.enabled === true;
  }

  async function route(name: string, enabled: boolean): Promise<void> {
    await call("POST", `/${name}/subdomain`, { enabled, previews_enabled: false });
    log(`[cloudflare] ${name}: ${enabled ? "enabled" : "disabled"}`);
  }

  function check(worker: FragmentWorker): string {
    const name = nameOf(worker.id);
    if (worker.config.name !== undefined && worker.config.name !== name)
      throw new CloudflareHostError(
        "worker-name",
        `${worker.id}: wrangler.jsonc names the Worker ${JSON.stringify(worker.config.name)}, not ${JSON.stringify(name)}`,
      );
    if (!(worker.config.main in worker.modules))
      throw new CloudflareHostError(
        "no-main-module",
        `${worker.id}: its main module ${JSON.stringify(worker.config.main)} is not among its modules`,
      );
    return name;
  }

  /** Upload the script; `from` is the deployed migration tag (none for a first deploy). */
  async function put(
    name: string,
    worker: FragmentWorker,
    from: string | undefined,
  ): Promise<DeployResult> {
    const { config } = worker;
    const all = config.migrations ?? [];
    let pending: readonly WranglerMigration[] = all;
    if (from !== undefined) {
      const at = all.findIndex((m) => m.tag === from);
      if (at < 0)
        throw new CloudflareHostError(
          "unknown-migration-tag",
          `${worker.id}: the deployed migration tag ${JSON.stringify(from)} is not in its wrangler.jsonc`,
        );
      pending = all.slice(at + 1);
    }
    const bindings: Binding[] = [
      ...(config.durable_objects?.bindings ?? []).map(
        (b): Binding => ({
          type: "durable_object_namespace",
          name: b.name,
          class_name: b.class_name,
        }),
      ),
      ...Object.entries(config.vars ?? {}).map(
        ([n, text]): Binding => ({ type: "plain_text", name: n, text: String(text) }),
      ),
    ];
    const taken = new Set(bindings.map((b) => b.name));
    const secrets = options.secrets ? await options.secrets.bindings(worker.id) : {};
    for (const [n, text] of Object.entries(secrets)) {
      if (taken.has(n))
        throw new CloudflareHostError(
          "binding-conflict",
          `${worker.id}: the secret ${n} has the name of another binding of its Worker`,
        );
      bindings.push({ type: "secret_text", name: n, text });
    }
    const last = pending.at(-1);
    const metadata: Record<string, unknown> = {
      main_module: config.main,
      ...(config.compatibility_date ? { compatibility_date: config.compatibility_date } : {}),
      ...(config.compatibility_flags?.length
        ? { compatibility_flags: [...config.compatibility_flags] }
        : {}),
      bindings,
      ...(last
        ? {
            migrations: {
              ...(from !== undefined ? { old_tag: from } : {}),
              new_tag: last.tag,
              steps: pending.map(migrationStep),
            },
          }
        : {}),
      tags: [FRAGMENT_TAG, versionTag(worker.version)],
    };
    const form = new FormData();
    form.set(
      "metadata",
      new Blob([JSON.stringify(metadata)], { type: "application/json" }),
      "metadata.json",
    );
    for (const [path, content] of Object.entries(worker.modules)) {
      form.set(path, new Blob([content as Blob], { type: MODULE_TYPE }), path);
    }
    await call("PUT", `/${name}`, form);
    const migrationTag = last?.tag ?? from;
    log(
      `[cloudflare] ${name}: deployed ${worker.version}` +
        (migrationTag ? ` (migration ${migrationTag})` : "") +
        `, ${Object.keys(secrets).length} secret(s)`,
    );
    return { worker: name, ...(migrationTag ? { migrationTag } : {}) };
  }

  return {
    workerName: nameOf,

    async install(worker) {
      const name = check(worker);
      await token();
      const existing = await deployed(name);
      if (existing && (await routed(name)))
        throw new CloudflareHostError("already-installed", `${worker.id} is already installed`);
      const result = await put(name, worker, existing?.migration_tag);
      await route(name, true);
      return result;
    },

    async upgrade(worker) {
      const name = check(worker);
      await token();
      const existing = await deployed(name);
      if (!existing)
        throw new CloudflareHostError("not-installed", `${worker.id} is not installed`);
      return put(name, worker, existing.migration_tag);
    },

    async remove(id, opts) {
      const name = nameOf(id);
      if (opts?.withData) {
        await call("DELETE", `/${name}?force=true`);
        log(`[cloudflare] ${name}: deleted with its data`);
        return;
      }
      await route(name, false);
    },

    async enable(id) {
      await route(nameOf(id), true);
    },

    async disable(id) {
      await route(nameOf(id), false);
    },

    async state(id) {
      const name = nameOf(id);
      if (!(await deployed(name))) return "absent";
      return (await routed(name)) ? "enabled" : "disabled";
    },
  };
}
