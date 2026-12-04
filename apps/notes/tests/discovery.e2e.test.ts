// Seam 2 (statewalker/statewalker-root#260): discovery and the HTTP and MCP endpoints, in each
// launch configuration (scripts/launch.mjs):
//
//   - `/fragments/{id}/.well-known/openapi.json` from the archive, no DO woken (a disabled server
//     half still has its catalogue served);
//   - `/.well-known/host.json`, the runtime's description;
//   - `/fragments/.well-known/index.json`, filtered by the caller's capability;
//   - notes' `http`-exposed commands answer over HTTP, an unexposed one does not;
//   - MCP at `/fragments/{id}/.well-known/mcp` and `/.well-known/mcp` lists and calls only
//     `mcp`-exposed commands, and a call the capability does not grant is refused;
//   - each with its `/peers/<self>/…` form.
//
// On `node` and `wrangler` the calls come from this process, as an outside peer or MCP client
// would make them (the official MCP client); on `browser` the host is the page's ServiceWorker, so
// they come from the page. Either way the page answers what depends on the caller.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const NOTES = "org.statewalker.notes";
const PEER = "peer-self";
const HAS_WRANGLER = existsSync(join(ROOT, "node_modules", ".bin", "wrangler"));
const LIST = "org_statewalker_notes__list-notes";
const COUNT = "org_statewalker_notes__count-notes";
const ADD = "org_statewalker_notes__add-note";

let browser: Browser;
beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html"))) {
    throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/notes first`);
  }
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

/** The app opened, its server halves ready and its page serving the endpoints. */
async function open(app: Launched): Promise<Page> {
  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(app.url);
  await page.waitForFunction(() => window.platform !== undefined && window.launch !== undefined);
  if (app.mode === "browser") {
    await page.waitForFunction(() => window.fragmentServers !== undefined);
    await page.evaluate(() => window.fragmentServers?.settled());
  }
  await page.waitForFunction(() => window.endpointsServed !== undefined);
  await page.evaluate(() => window.endpointsServed?.connected());
  return page;
}

/**
 * Capabilities issued in the page to a peer: `all` grants notes' three commands, `countOnly`
 * only count-notes; the policy allows notes' commands.
 */
async function capabilities(page: Page) {
  return page.evaluate((id) => {
    const security = window.platform.security;
    const tools = Object.fromEntries(
      ["list-notes", "count-notes", "add-note"].map((c) => [`${id}/${c}`, "allow" as const]),
    );
    security.setPolicy({ tools });
    const peer = { kind: "peer", id: "test-peer" } as const;
    return {
      all: security.issue(peer, {
        permissions: ["list-notes", "count-notes", "add-note"].map((c) => `tools.use:${id}/${c}`),
      }),
      countOnly: security.issue(peer, { permissions: [`tools.use:${id}/count-notes`] }),
    };
  }, NOTES);
}

interface Answer {
  status: number;
  text: string;
  json?: unknown;
}

/** A request to the host: from this process (server hosts), or from the page (browser). */
function requester(app: Launched, page: Page) {
  return async (
    path: string,
    init: { method?: string; body?: unknown; capability?: string } = {},
  ): Promise<Answer> => {
    const request = {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: {
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.capability ? { authorization: `Bearer ${init.capability}` } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    };
    const { status, text } =
      app.mode === "browser"
        ? await page.evaluate(
            async ([p, r]) => {
              const res = await fetch(p, r);
              return { status: res.status, text: await res.text() };
            },
            [path, request] as const,
          )
        : await fetch(new URL(path, app.url), request).then(async (res) => ({
            status: res.status,
            text: await res.text(),
          }));
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status, text, json };
  };
}

/** JSON-RPC to an MCP endpoint, as raw requests (the page has no MCP client). */
async function rawMcp(
  request: ReturnType<typeof requester>,
  path: string,
  capability: string,
): Promise<{ list: () => Promise<string[]>; call: (name: string) => Promise<Answer> }> {
  let id = 0;
  const rpc = (method: string, params?: unknown) =>
    request(path, {
      capability,
      body: { jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) },
    });
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  expect(init.status, init.text).toBe(200);
  return {
    list: async () =>
      (
        (await rpc("tools/list")).json as { result: { tools: { name: string }[] } }
      ).result.tools.map((t) => t.name),
    call: (name) => rpc("tools/call", { name, arguments: {} }),
  };
}

/** The official MCP client on a server host's endpoint. */
async function mcpClient(app: Launched, path: string, capability: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, app.url), {
      requestInit: { headers: { authorization: `Bearer ${capability}` } },
    }),
  );
  return client;
}

const RUNTIME = { browser: "cellb-browser", node: "cellb-node", wrangler: "wrangler" } as const;

for (const mode of ["browser", "node", "wrangler"] as const) {
  describe.skipIf(mode === "wrangler" && !HAS_WRANGLER)(`launch configuration: ${mode}`, () => {
    let app: Launched;
    let data: string | undefined;
    beforeAll(async () => {
      data = mode === "browser" ? undefined : mkdtempSync(join(tmpdir(), `notes-${mode}-`));
      app = await launch(mode, { peerId: PEER, ...(data ? { data } : {}) });
    }, 180_000);
    afterAll(async () => {
      await app?.close();
      if (data) rmSync(data, { recursive: true, force: true });
    });

    it("serves a fragment's openapi.json from its archive, without waking its DO", async () => {
      const page = await open(app);
      const request = requester(app, page);
      const catalogue = await request(`fragments/${NOTES}/.well-known/openapi.json`);
      expect(catalogue.status, catalogue.text).toBe(200);
      expect(catalogue.json).toMatchObject({
        openapi: "3.1.0",
        "x-fragment": NOTES,
        paths: {
          "/commands/list-notes": {
            post: { operationId: "list-notes", "x-exposures": { mcp: {} } },
          },
          "/notes/count": {
            post: { operationId: "count-notes", "x-exposures": { http: { path: "/notes/count" } } },
          },
          "/commands/add-note": { post: { operationId: "add-note" } },
        },
      });
      expect(
        (await request(`peers/${PEER}/fragments/${NOTES}/.well-known/openapi.json`)).json,
      ).toEqual(catalogue.json);
      expect((await request("fragments/org.example.nope/.well-known/openapi.json")).status).toBe(
        404,
      );
      if (mode !== "wrangler") {
        // Its server half disabled (its DO answers nothing), the catalogue is still served.
        if (mode === "browser")
          await page.evaluate(async (id) => {
            await window.fragmentServers?.pool.disable(id);
          }, NOTES);
        else await app.host?.disable(NOTES);
        expect((await request(`fragments/${NOTES}/notes`)).status).toBe(503);
        const again = await request(`fragments/${NOTES}/.well-known/openapi.json`);
        expect(again.status, again.text).toBe(200);
        expect(again.json).toEqual(catalogue.json);
        if (mode === "browser")
          await page.evaluate(async (id) => {
            await window.fragmentServers?.pool.enable(id);
          }, NOTES);
        else await app.host?.enable(NOTES);
      }
      await page.context().close();
    }, 120_000);

    it("publishes host.json: runtime, version, bindings, limits", async () => {
      const page = await open(app);
      const request = requester(app, page);
      const host = await request(".well-known/host.json");
      expect(host.status, host.text).toBe(200);
      const description = host.json as {
        runtime: string;
        version: string;
        supported: string[];
        bindings: Record<string, { supported: boolean }>;
        limits: Record<string, number>;
        platform: { version: string; bindings: string[] };
      };
      expect(description.runtime).toBe(RUNTIME[mode]);
      expect(description.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(description.supported).toContain("durable_objects");
      expect(description.bindings.durable_objects).toMatchObject({ supported: true });
      expect(description.limits).toBeTypeOf("object");
      expect(description.platform.version).toMatch(/^\d+\.\d+\.\d+/);
      if (mode === "node") expect(description.platform.bindings).toContain("host-jobs");
      if (mode === "browser") expect(description.limits.storageQuota).toBeGreaterThan(0);
      const viaPeer = await request(`peers/${PEER}/.well-known/host.json`);
      expect((viaPeer.json as { runtime: string }).runtime).toBe(RUNTIME[mode]);
      await page.context().close();
    }, 120_000);

    it("lists in the index the fragments the caller may call, and needs a capability", async () => {
      const page = await open(app);
      const request = requester(app, page);
      const { all } = await capabilities(page);
      expect((await request("fragments/.well-known/index.json")).status).toBe(401);
      const index = await request("fragments/.well-known/index.json", { capability: all });
      expect(index.status, index.text).toBe(200);
      expect(index.json).toEqual({
        fragments: [
          {
            id: NOTES,
            version: "0.1.0",
            name: "Notes",
            description: "Write short notes.",
            openapi: `/fragments/${NOTES}/.well-known/openapi.json`,
            mcp: `/fragments/${NOTES}/.well-known/mcp`,
          },
        ],
      });
      const viaPeer = await request(`peers/${PEER}/fragments/.well-known/index.json`, {
        capability: all,
      });
      expect(viaPeer.json).toEqual(index.json);
      await page.context().close();
    }, 120_000);

    it("answers notes' http-exposed commands over HTTP, and not an unexposed one", async () => {
      const page = await open(app);
      const request = requester(app, page);
      const { all } = await capabilities(page);
      const text = `over http ${Date.now().toString(36)}`;
      await page.evaluate(
        (t) => window.platform.commands.call("org.statewalker.notes/add-note", { text: t }),
        text,
      );
      const count = await request(`fragments/${NOTES}/notes/count`, { body: {}, capability: all });
      expect(count.status, count.text).toBe(200);
      const counted = (count.json as { count: number }).count;
      expect(counted).toBeGreaterThan(0);
      const listed = await request(`fragments/${NOTES}/commands/list-notes`, {
        body: {},
        capability: all,
      });
      expect(listed.status, listed.text).toBe(200);
      expect((listed.json as { notes: { text: string }[] }).notes.map((n) => n.text)).toContain(
        text,
      );
      const viaPeer = await request(`peers/${PEER}/fragments/${NOTES}/notes/count`, {
        body: {},
        capability: all,
      });
      expect(viaPeer.json).toEqual({ count: counted });
      // add-note is granted, but not exposed: its path is not a command here.
      const unexposed = await request(`fragments/${NOTES}/commands/add-note`, {
        body: { text: "never" },
        capability: all,
      });
      expect(unexposed.status, unexposed.text).toBe(404);
      expect(
        (await request(`fragments/${NOTES}/notes/count`, { body: {}, capability: all })).json,
      ).toEqual({ count: counted });
      // No capability: refused before the bus.
      expect((await request(`fragments/${NOTES}/notes/count`, { body: {} })).status).toBe(401);
      await page.context().close();
    }, 120_000);

    it("lists and calls only mcp-exposed commands at both MCP endpoints, and refuses ungranted calls", async () => {
      const page = await open(app);
      const { all, countOnly } = await capabilities(page);
      for (const path of [".well-known/mcp", `fragments/${NOTES}/.well-known/mcp`]) {
        if (mode === "browser") {
          const request = requester(app, page);
          const mcp = await rawMcp(request, path, all);
          expect(await mcp.list()).toEqual([LIST]);
          const called = (await mcp.call(LIST)).json as {
            result: { isError?: boolean; structuredContent: { notes: unknown[] } };
          };
          expect(called.result.isError).toBeFalsy();
          expect(Array.isArray(called.result.structuredContent.notes)).toBe(true);
          for (const name of [COUNT, ADD])
            expect(((await mcp.call(name)).json as { error: { code: number } }).error.code).toBe(
              -32602,
            );
          const narrow = await rawMcp(request, path, countOnly);
          expect(await narrow.list()).toEqual([]);
          const refused = (await narrow.call(LIST)).json as {
            result: { isError: boolean; content: { text: string }[] };
          };
          expect(refused.result.isError).toBe(true);
          expect(refused.result.content[0]?.text).toContain("forbidden");
        } else {
          const client = await mcpClient(app, path, all);
          expect((await client.listTools()).tools.map((t) => t.name)).toEqual([LIST]);
          const called = await client.callTool({ name: LIST, arguments: {} });
          expect(called.isError).toBeFalsy();
          expect(Array.isArray((called.structuredContent as { notes: unknown[] }).notes)).toBe(
            true,
          );
          for (const name of [COUNT, ADD])
            await expect(client.callTool({ name, arguments: {} })).rejects.toThrow(/no tool/);
          await client.close();
          const narrow = await mcpClient(app, path, countOnly);
          expect((await narrow.listTools()).tools).toEqual([]);
          const refused = await narrow.callTool({ name: LIST, arguments: {} });
          expect(refused.isError).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("forbidden");
          await narrow.close();
        }
      }
      await page.context().close();
    }, 120_000);

    // statewalker/statewalker-platform#134: the relay drops a page that has gone within seconds,
    // whether or not the server has seen its socket close, and a request sent to it does not wait
    // out the relay's 30 s timeout. One request each, no poll.
    const needsPage = () =>
      fetch(new URL("fragments/.well-known/index.json", app.url), {
        headers: { authorization: "Bearer x" },
      });

    it.skipIf(mode === "browser")(
      "answers 503 within 6 s of its only page closing, with one request",
      async () => {
        const page = await open(app);
        await page.context().close();
        const closed = Date.now();
        expect((await needsPage()).status).toBe(503);
        expect(Date.now() - closed).toBeLessThan(6_000);
      },
      60_000,
    );

    it.skipIf(mode === "browser")(
      "answers 503 within 6 s for a page that went silent with its stream still open",
      async () => {
        const page = await open(app);
        // Paused in the debugger (at its next statement: the next event), the page runs nothing
        // while its connections stay open: gone, as far as the relay can tell, without its socket
        // closing (the case the old relay waited 30 s on).
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Debugger.enable");
        await cdp.send("Debugger.pause");
        const frozen = Date.now();
        const answer = await needsPage();
        expect(answer.status, await answer.text()).toBe(503);
        expect(Date.now() - frozen).toBeLessThan(6_000);
        await page.context().close();
      },
      60_000,
    );

    it.skipIf(mode === "browser")(
      "answers 503 for what needs a page when none is open",
      async () => {
        const request = (path: string) =>
          fetch(new URL(path, app.url), { headers: { authorization: "Bearer x" } });
        // The pages of the earlier tests are closed; their event streams leave with them.
        await expect
          .poll(async () => (await request("fragments/.well-known/index.json")).status, {
            timeout: 10_000,
          })
          .toBe(503);
        expect((await request(".well-known/host.json")).status).toBe(200);
      },
      60_000,
    );
  });
}
