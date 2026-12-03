import { beforeEach, describe, expect, it } from "vitest";
import {
  CloudflareApiError,
  type CloudflareHost,
  CloudflareHostError,
  createCloudflareHost,
  type FragmentWorker,
  type TokenSource,
} from "../src/index.js";

const ACCOUNT = "acc123";
const TOKEN = "cf-token-very-secret";
const ID = "org.statewalker.notes-export";
const NAME = "org-statewalker-notes-export";

interface Call {
  method: string;
  path: string;
  query: string;
  auth: string | null;
  metadata?: Record<string, unknown>;
  modules?: Record<string, { type: string; text: string }>;
  json?: unknown;
}

/** An in-memory Cloudflare Workers API: scripts, their migration tag and workers.dev state. */
function fakeCloudflare() {
  const calls: Call[] = [];
  const scripts = new Map<
    string,
    { migration_tag?: string; metadata: Record<string, unknown>; subdomain: boolean }
  >();
  const failNext: { status: number; code: number; message: string }[] = [];
  const envelope = (result: unknown, status = 200) =>
    new Response(JSON.stringify({ success: true, errors: [], messages: [], result }), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    const path = url.pathname.replace(`/client/v4/accounts/${ACCOUNT}/workers/scripts`, "");
    const call: Call = { method, path, query: url.search, auth };
    if (init?.body instanceof FormData) {
      const form = init.body;
      const meta = form.get("metadata");
      call.metadata = JSON.parse(await (meta as Blob).text());
      call.modules = {};
      for (const [key, value] of form.entries()) {
        if (key === "metadata") continue;
        call.modules[key] = { type: (value as Blob).type, text: await (value as Blob).text() };
      }
    } else if (typeof init?.body === "string") {
      call.json = JSON.parse(init.body);
    }
    calls.push(call);
    if (auth !== `Bearer ${TOKEN}`)
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: "Authentication error" }],
        }),
        { status: 403 },
      );
    const failure = failNext.shift();
    if (failure)
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: failure.code, message: failure.message }],
          messages: [],
          result: null,
        }),
        { status: failure.status },
      );
    const [, name, sub] = path.split("/");
    if (method === "GET" && path === "")
      return envelope(
        [...scripts].map(([id, s]) => ({
          id,
          ...(s.migration_tag ? { migration_tag: s.migration_tag } : {}),
        })),
      );
    if (!name) return new Response("not found", { status: 404 });
    if (method === "PUT" && !sub) {
      const metadata = call.metadata ?? {};
      const previous = scripts.get(name);
      const migrations = metadata.migrations as { old_tag?: string; new_tag?: string } | undefined;
      if (previous?.migration_tag && migrations && migrations.old_tag !== previous.migration_tag)
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10079, message: "old_tag mismatch" }],
          }),
          { status: 400 },
        );
      scripts.set(name, {
        metadata,
        subdomain: previous?.subdomain ?? false,
        ...(migrations?.new_tag
          ? { migration_tag: migrations.new_tag }
          : previous?.migration_tag
            ? { migration_tag: previous.migration_tag }
            : {}),
      });
      return envelope({ id: name });
    }
    const script = scripts.get(name);
    if (!script)
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
        }),
        { status: 404 },
      );
    if (method === "GET" && sub === "subdomain")
      return envelope({ enabled: script.subdomain, previews_enabled: false });
    if (method === "POST" && sub === "subdomain") {
      script.subdomain = (call.json as { enabled: boolean }).enabled;
      return envelope({ enabled: script.subdomain, previews_enabled: false });
    }
    if (method === "DELETE" && !sub) {
      scripts.delete(name);
      return envelope(null);
    }
    return new Response("unexpected", { status: 500 });
  };
  return { calls, scripts, failNext, fetch: fetchImpl as typeof fetch };
}

/** A vault scope holding the account token. */
function vaultScope(values: Record<string, string> = { CLOUDFLARE_API_TOKEN: TOKEN }) {
  const reads: string[] = [];
  const scope: TokenSource & { reads: string[] } = {
    reads,
    async get(name) {
      reads.push(name);
      return values[name];
    },
  };
  return scope;
}

const MODULE =
  "export class ExportsFragment {}\nexport default { fetch() { return new Response('ok'); } };";

function worker(version: string, extra: Partial<FragmentWorker["config"]> = {}): FragmentWorker {
  return {
    id: ID,
    version,
    config: {
      name: NAME,
      main: "server/index.js",
      compatibility_date: "2025-06-01",
      durable_objects: { bindings: [{ name: "FRAGMENT", class_name: "ExportsFragment" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["ExportsFragment"] }],
      ...extra,
    },
    modules: { "server/index.js": MODULE },
  };
}

describe("createCloudflareHost", () => {
  let api: ReturnType<typeof fakeCloudflare>;
  let logs: unknown[][];
  let token: ReturnType<typeof vaultScope>;
  let bindings: Record<string, Record<string, string>>;
  let host: CloudflareHost;

  beforeEach(() => {
    api = fakeCloudflare();
    logs = [];
    token = vaultScope();
    bindings = {};
    host = createCloudflareHost({
      accountId: ACCOUNT,
      token,
      secrets: { bindings: async (id) => bindings[id] ?? {} },
      fetch: api.fetch,
      log: (...args) => logs.push(args),
    });
  });

  it("names the Worker after the fragment id", () => {
    expect(host.workerName("org.statewalker.notes-export")).toBe(NAME);
    expect(host.workerName("system.tasks")).toBe("system-tasks");
  });

  it("installs a fragment Worker: one module upload with its DO, migrations and secrets, then its route", async () => {
    bindings[ID] = { API_KEY: "k-1" };
    const result = await host.install(
      worker("1.0.0", { vars: { MODE: "prod" }, compatibility_flags: ["nodejs_compat"] }),
    );
    expect(result).toEqual({ worker: NAME, migrationTag: "v1" });
    expect(api.calls.map((c) => `${c.method} ${c.path}${c.query}`)).toEqual([
      "GET ",
      `PUT /${NAME}`,
      `POST /${NAME}/subdomain`,
    ]);
    const put = api.calls[1];
    expect(put?.metadata).toEqual({
      main_module: "server/index.js",
      compatibility_date: "2025-06-01",
      compatibility_flags: ["nodejs_compat"],
      bindings: [
        { type: "durable_object_namespace", name: "FRAGMENT", class_name: "ExportsFragment" },
        { type: "plain_text", name: "MODE", text: "prod" },
        { type: "secret_text", name: "API_KEY", text: "k-1" },
      ],
      migrations: { new_tag: "v1", steps: [{ new_sqlite_classes: ["ExportsFragment"] }] },
      tags: ["statewalker-fragment", "version-1-0-0"],
    });
    expect(put?.modules).toEqual({
      "server/index.js": { type: "application/javascript+module", text: MODULE },
    });
    expect(api.calls[2]?.json).toEqual({ enabled: true, previews_enabled: false });
    expect(api.scripts.get(NAME)?.subdomain).toBe(true);
  });

  it("refuses a wrangler config whose name is not the fragment's Worker name", async () => {
    await expect(host.install(worker("1.0.0", { name: "something-else" }))).rejects.toMatchObject({
      code: "worker-name",
    });
    expect(api.calls).toEqual([]);
  });

  it("refuses a main module the fragment does not ship", async () => {
    const w = worker("1.0.0");
    await expect(host.install({ ...w, modules: {} })).rejects.toMatchObject({
      code: "no-main-module",
    });
    expect(api.calls).toEqual([]);
  });

  it("upgrades a Worker with only the migrations after its deployed tag", async () => {
    await host.install(worker("1.0.0"));
    api.calls.length = 0;
    const result = await host.upgrade(
      worker("1.1.0", {
        migrations: [
          { tag: "v1", new_sqlite_classes: ["ExportsFragment"] },
          { tag: "v2", renamed_classes: [{ from: "ExportsFragment", to: "Exports" }] },
        ],
        durable_objects: { bindings: [{ name: "FRAGMENT", class_name: "Exports" }] },
      }),
    );
    expect(result).toEqual({ worker: NAME, migrationTag: "v2" });
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET ", `PUT /${NAME}`]);
    expect(api.calls[1]?.metadata?.migrations).toEqual({
      old_tag: "v1",
      new_tag: "v2",
      steps: [{ renamed_classes: [{ from: "ExportsFragment", to: "Exports" }] }],
    });
    expect(api.calls[1]?.metadata?.tags).toEqual(["statewalker-fragment", "version-1-1-0"]);
  });

  it("upgrades with no migrations when none are new", async () => {
    await host.install(worker("1.0.0"));
    api.calls.length = 0;
    await host.upgrade(worker("1.0.1"));
    expect(api.calls[1]?.metadata).not.toHaveProperty("migrations");
    expect(api.scripts.get(NAME)?.migration_tag).toBe("v1");
  });

  it("refuses to upgrade a Worker that is not deployed, or one whose deployed tag the config lacks", async () => {
    await expect(host.upgrade(worker("1.0.0"))).rejects.toMatchObject({ code: "not-installed" });
    await host.install(worker("1.0.0"));
    await expect(
      host.upgrade(worker("2.0.0", { migrations: [{ tag: "w1", new_sqlite_classes: ["X"] }] })),
    ).rejects.toMatchObject({ code: "unknown-migration-tag" });
  });

  it("refuses to install a fragment twice", async () => {
    await host.install(worker("1.0.0"));
    await expect(host.install(worker("1.0.0"))).rejects.toMatchObject({
      code: "already-installed",
    });
  });

  it("removes a fragment keeping its data: the Worker stays, off its route; a reinstall finds it", async () => {
    await host.install(worker("1.0.0"));
    api.calls.length = 0;
    await host.remove(ID);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /${NAME}/subdomain`]);
    expect(api.calls[0]?.json).toEqual({ enabled: false, previews_enabled: false });
    expect(api.scripts.has(NAME)).toBe(true);
    expect(await host.state(ID)).toBe("disabled");

    api.calls.length = 0;
    await host.install(worker("1.0.0"));
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET ",
      `GET /${NAME}/subdomain`,
      `PUT /${NAME}`,
      `POST /${NAME}/subdomain`,
    ]);
    expect(api.calls[1]?.metadata?.migrations).toBeUndefined();
    expect(await host.state(ID)).toBe("enabled");
  });

  it("removes a fragment with its data: the Worker and its Durable Objects are deleted", async () => {
    await host.install(worker("1.0.0"));
    api.calls.length = 0;
    await host.remove(ID, { withData: true });
    expect(api.calls.map((c) => `${c.method} ${c.path}${c.query}`)).toEqual([
      `DELETE /${NAME}?force=true`,
    ]);
    expect(api.scripts.has(NAME)).toBe(false);
    expect(await host.state(ID)).toBe("absent");
  });

  it("disables and enables a Worker through its route", async () => {
    await host.install(worker("1.0.0"));
    await host.disable(ID);
    expect(await host.state(ID)).toBe("disabled");
    await host.enable(ID);
    expect(await host.state(ID)).toBe("enabled");
  });

  it("sets declared secrets as Cloudflare secrets on every deploy, dropping those no longer set", async () => {
    bindings[ID] = { API_KEY: "k-1", OTHER: "o-1" };
    await host.install(worker("1.0.0"));
    bindings[ID] = { API_KEY: "k-2" };
    await host.upgrade(worker("1.0.1"));
    const secrets = ((api.scripts.get(NAME)?.metadata.bindings ?? []) as { type: string }[]).filter(
      (b) => b.type === "secret_text",
    );
    expect(secrets).toEqual([{ type: "secret_text", name: "API_KEY", text: "k-2" }]);
  });

  it("refuses a secret that collides with another binding of the Worker", async () => {
    bindings[ID] = { FRAGMENT: "x" };
    await expect(host.install(worker("1.0.0"))).rejects.toMatchObject({ code: "binding-conflict" });
  });

  it("reads the account token from the vault on every call, under CLOUDFLARE_API_TOKEN by default", async () => {
    await host.install(worker("1.0.0"));
    expect(token.reads.length).toBeGreaterThan(0);
    expect(new Set(token.reads)).toEqual(new Set(["CLOUDFLARE_API_TOKEN"]));
    expect(api.calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("refuses to deploy without a token in the vault", async () => {
    const h = createCloudflareHost({ accountId: ACCOUNT, token: vaultScope({}), fetch: api.fetch });
    await expect(h.install(worker("1.0.0"))).rejects.toMatchObject({ code: "no-token" });
    expect(api.calls).toEqual([]);
  });

  it("passes a locked vault's error on, deploying nothing", async () => {
    const locked = new Error("The vault is locked: unlock it to use secrets.");
    const h = createCloudflareHost({
      accountId: ACCOUNT,
      token: {
        get: async () => {
          throw locked;
        },
      },
      fetch: api.fetch,
    });
    await expect(h.install(worker("1.0.0"))).rejects.toBe(locked);
    expect(api.calls).toEqual([]);
  });

  it("reports the API's errors with their codes, never the token", async () => {
    // The listing fails.
    api.failNext.push({ status: 400, code: 10021, message: "Uncaught SyntaxError" });
    const error = await host.install(worker("1.0.0")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloudflareApiError);
    expect((error as CloudflareApiError).status).toBe(400);
    api.failNext.push({ status: 500, code: 10013, message: "internal" });
    const second = await host.remove(ID, { withData: true }).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(CloudflareApiError);
    for (const e of [error, second] as CloudflareApiError[]) {
      expect(e.message).not.toContain(TOKEN);
      expect(JSON.stringify(e)).not.toContain(TOKEN);
      expect(e.errors[0]?.code).toBeGreaterThan(1000);
    }
  });

  it("never logs the token or a secret's value", async () => {
    bindings[ID] = { API_KEY: "secret-value-123" };
    await host.install(worker("1.0.0"));
    await host.upgrade(worker("1.0.1"));
    await host.remove(ID, { withData: true });
    expect(logs.length).toBeGreaterThan(0);
    const text = JSON.stringify(logs);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("secret-value-123");
  });

  it("validates the account id and fragment id", async () => {
    expect(() => createCloudflareHost({ accountId: "../x", token, fetch: api.fetch })).toThrow(
      CloudflareHostError,
    );
    await expect(host.remove("Not An Id")).rejects.toMatchObject({ code: "invalid-id" });
  });
});
