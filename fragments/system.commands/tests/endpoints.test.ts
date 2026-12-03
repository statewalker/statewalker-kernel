// The HTTP and MCP endpoints of the bus (statewalker/statewalker-root#260): what a host relays to
// the shell. `answer(request)` takes a fetch Request with this host's paths and answers a
// Response, or undefined when the path is not an endpoint. Every call is a gated caller's: the
// capability in `Authorization: Bearer`.
import { describe, expect, it } from "vitest";
import {
  type CallGate,
  type CommandEntry,
  commandCatalogue,
  createCommandEndpoints,
  endpointRoute,
  ownPath,
} from "../src/index.js";
import { command, fragment, operation, platform } from "./helpers.js";

const NOTES = "org.example.notes";
const OTHER = "org.example.other";
const textInput = { type: "object", required: ["text"], properties: { text: { type: "string" } } };

const notes = () =>
  fragment(NOTES, {
    commands: [
      command(operation("list-notes", { type: "object" }, { type: "object" }), {
        exposures: { mcp: {} },
      }),
      command(operation("count-notes", { type: "object" }, { type: "object" }), {
        exposures: { http: { path: "/notes/count" } },
      }),
      command(operation("add-note", textInput), {}),
      command(
        operation("find-note", textInput, undefined, {
          responses: {
            404: {
              description: "none",
              content: {
                "application/json": {
                  schema: { type: "object", properties: { code: { const: "not-found" } } },
                },
              },
            },
          },
        }),
        { exposures: { http: { path: "/notes/find" }, mcp: {} } },
      ),
    ],
  });
const other = () =>
  fragment(OTHER, {
    commands: [
      command(operation("ping", { type: "object" }, { type: "object" }), {
        exposures: { mcp: {} },
      }),
    ],
  });
const handlers = {
  [NOTES]: {
    "list-notes": () => ({ notes: ["a", "b"] }),
    "count-notes": () => ({ count: 2 }),
    "add-note": () => ({}),
    "find-note": async ({ text }: { text: string }) => {
      const { CommandFailure } = await import("../src/index.js");
      if (text !== "a") throw new CommandFailure("not-found", `no note "${text}"`);
      return { text };
    },
  },
  [OTHER]: { ping: () => ({ pong: true }) },
};

/** A gate letting through the capability "all", and "notes" for notes' commands only. */
const gate: CallGate = ({ command, caller }) => {
  if (caller.capability === "all") return;
  if (caller.capability === "notes" && command.fragment === NOTES) return;
  throw new Error(`no grant of ${command.id}`);
};
const mayCall = (capability: string, entry: CommandEntry) =>
  capability === "all" || (capability === "notes" && entry.fragment === NOTES);

async function endpoints() {
  const { bus } = await platform([notes(), other()], handlers, { gate });
  return createCommandEndpoints({
    bus,
    mayCall,
    fragments: () => [
      { id: NOTES, version: "1.0.0", name: "Notes" },
      { id: OTHER, version: "1.0.0" },
      { id: "org.example.quiet", version: "1.0.0" },
    ],
    server: { name: "test", version: "1.0.0" },
  });
}

const post = (path: string, body: unknown, capability?: string) =>
  new Request(`http://host${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(capability ? { authorization: `Bearer ${capability}` } : {}),
    },
    body: JSON.stringify(body),
  });

const rpc = (path: string, method: string, params?: unknown, capability = "all", id = 1) =>
  post(
    path,
    { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) },
    capability,
  );

describe("routes", () => {
  const paths = (id: string) => (id === NOTES ? ["/notes/count"] : undefined);
  it("names the host's own documents, the relayed endpoints, and nothing else", () => {
    expect(endpointRoute("/.well-known/host.json", "GET", paths)).toEqual({ kind: "host" });
    expect(endpointRoute(`/fragments/${NOTES}/.well-known/openapi.json`, "GET", paths)).toEqual({
      kind: "openapi",
      fragment: NOTES,
    });
    expect(endpointRoute("/fragments/.well-known/index.json", "GET", paths)).toEqual({
      kind: "index",
    });
    expect(endpointRoute("/.well-known/mcp", "POST", paths)).toEqual({ kind: "mcp" });
    expect(endpointRoute(`/fragments/${NOTES}/.well-known/mcp`, "POST", paths)).toEqual({
      kind: "mcp",
      fragment: NOTES,
    });
    expect(endpointRoute(`/fragments/${NOTES}/notes/count`, "POST", paths)).toEqual({
      kind: "command",
      fragment: NOTES,
      path: "/notes/count",
    });
    // The server half's own paths, and a GET of a command's path, are not endpoints.
    expect(endpointRoute(`/fragments/${NOTES}/notes/count`, "GET", paths)).toBeUndefined();
    expect(endpointRoute(`/fragments/${NOTES}/notes`, "POST", paths)).toBeUndefined();
    expect(endpointRoute("/index.html", "GET", paths)).toBeUndefined();
  });

  it("reads this host's own peer path as the plain one, and leaves another peer's", () => {
    expect(ownPath("/peers/me/.well-known/host.json", "me")).toBe("/.well-known/host.json");
    expect(ownPath(`/peers/me/fragments/${NOTES}/x`, "me")).toBe(`/fragments/${NOTES}/x`);
    expect(ownPath("/peers/you/.well-known/host.json", "me")).toBe(
      "/peers/you/.well-known/host.json",
    );
    expect(ownPath("/peers/me/.well-known/host.json")).toBe("/peers/me/.well-known/host.json");
  });
});

describe("the catalogue", () => {
  it("is the fragment's commands as OpenAPI 3.1, each at its HTTP path or /commands/<id>", () => {
    const catalogue = commandCatalogue({ id: NOTES, version: "1.0.0", name: "Notes" }, [
      { point: "commands", data: { operation: { operationId: "a" }, exposures: { mcp: {} } } },
      {
        point: "commands",
        data: { operation: { operationId: "b" }, exposures: { http: { path: "/b" } } },
      },
      { point: "views", data: {} },
    ]);
    expect(catalogue).toEqual({
      openapi: "3.1.0",
      info: { title: "Notes", version: "1.0.0" },
      "x-fragment": NOTES,
      paths: {
        "/commands/a": { post: { operationId: "a", "x-exposures": { mcp: {} } } },
        "/b": { post: { operationId: "b", "x-exposures": { http: { path: "/b" } } } },
      },
    });
    expect(
      commandCatalogue({ id: NOTES, version: "1.0.0" }, [{ point: "views", data: {} }]),
    ).toBeUndefined();
  });
});

describe("HTTP-exposed commands", () => {
  it("answer at their path under the fragment prefix with the command's output", async () => {
    const e = await endpoints();
    const res = await e.answer(post(`/fragments/${NOTES}/notes/count`, {}, "notes"));
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({ count: 2 });
    // An mcp exposure implies HTTP at /commands/<id>.
    const listed = await e.answer(post(`/fragments/${NOTES}/commands/list-notes`, {}, "notes"));
    expect(await listed?.json()).toEqual({ notes: ["a", "b"] });
  });

  it("leave an unexposed command's path to the server half", async () => {
    const e = await endpoints();
    expect(
      await e.answer(post(`/fragments/${NOTES}/commands/add-note`, { text: "x" }, "all")),
    ).toBeUndefined();
  });

  it("need a capability, and refuse one the gate refuses", async () => {
    const e = await endpoints();
    const anonymous = await e.answer(post(`/fragments/${NOTES}/notes/count`, {}));
    expect(anonymous?.status).toBe(401);
    expect(anonymous?.headers.get("www-authenticate")).toMatch(/^Bearer/);
    const refused = await e.answer(post(`/fragments/${NOTES}/notes/count`, {}, "nobody"));
    expect(refused?.status).toBe(403);
    expect(await refused?.json()).toMatchObject({ code: "forbidden" });
  });

  it("answer invalid input 400 and a declared error at its status", async () => {
    const e = await endpoints();
    const invalid = await e.answer(post(`/fragments/${NOTES}/notes/find`, { text: 1 }, "all"));
    expect(invalid?.status).toBe(400);
    expect(await invalid?.json()).toMatchObject({ code: "invalid-input" });
    const missing = await e.answer(post(`/fragments/${NOTES}/notes/find`, { text: "z" }, "all"));
    expect(missing?.status).toBe(404);
    expect(await missing?.json()).toMatchObject({ code: "not-found", message: 'no note "z"' });
    const notJson = await e.answer(
      new Request(`http://host/fragments/${NOTES}/notes/find`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer all" },
        body: "{",
      }),
    );
    expect(notJson?.status).toBe(400);
  });
});

describe("the fragment index", () => {
  it("lists the fragments whose commands the caller may call, with their documents", async () => {
    const e = await endpoints();
    const get = (capability?: string) =>
      e.answer(
        new Request("http://host/fragments/.well-known/index.json", {
          headers: capability ? { authorization: `Bearer ${capability}` } : {},
        }),
      );
    const notesOnly = await get("notes");
    expect(notesOnly?.status).toBe(200);
    expect(await notesOnly?.json()).toEqual({
      fragments: [
        {
          id: NOTES,
          version: "1.0.0",
          name: "Notes",
          openapi: `/fragments/${NOTES}/.well-known/openapi.json`,
          mcp: `/fragments/${NOTES}/.well-known/mcp`,
        },
      ],
    });
    const all = (await (await get("all"))?.json()) as { fragments: { id: string }[] };
    expect(all.fragments.map((f) => f.id)).toEqual([NOTES, OTHER]);
    expect((await get())?.status).toBe(401);
  });
});

describe("MCP", () => {
  it("initializes, echoing a protocol version it speaks", async () => {
    const e = await endpoints();
    const res = await e.answer(
      rpc("/.well-known/mcp", "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "c", version: "1" },
      }),
    );
    expect(await res?.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "test", version: "1.0.0" },
      },
    });
    const note = await e.answer(
      post("/.well-known/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }, "all"),
    );
    expect(note?.status).toBe(202);
  });

  it("lists only mcp-exposed commands the caller may call, everywhere or for one fragment", async () => {
    const e = await endpoints();
    const names = async (path: string, capability: string) =>
      (
        (await (await e.answer(rpc(path, "tools/list", {}, capability)))!.json()) as {
          result: { tools: { name: string }[] };
        }
      ).result.tools.map((t) => t.name);
    expect(await names("/.well-known/mcp", "all")).toEqual([
      "org_example_notes__list-notes",
      "org_example_notes__find-note",
      "org_example_other__ping",
    ]);
    expect(await names("/.well-known/mcp", "notes")).toEqual([
      "org_example_notes__list-notes",
      "org_example_notes__find-note",
    ]);
    expect(await names(`/fragments/${OTHER}/.well-known/mcp`, "all")).toEqual([
      "org_example_other__ping",
    ]);
  });

  it("calls a listed tool, and refuses one not exposed, not of the fragment, or not granted", async () => {
    const e = await endpoints();
    const call = async (path: string, name: string, capability = "all", args: unknown = {}) =>
      (await (
        await e.answer(rpc(path, "tools/call", { name, arguments: args }, capability))
      )?.json()) as {
        result?: { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
        error?: { code: number; message: string };
      };
    const ok = await call("/.well-known/mcp", "org_example_notes__list-notes");
    expect(ok.result?.isError).toBeFalsy();
    expect(ok.result?.structuredContent).toEqual({ notes: ["a", "b"] });
    expect(JSON.parse(ok.result?.content[0]?.text ?? "")).toEqual({ notes: ["a", "b"] });
    // http-only and unexposed commands are no tools.
    expect((await call("/.well-known/mcp", "org_example_notes__count-notes")).error?.code).toBe(
      -32602,
    );
    expect((await call("/.well-known/mcp", "org_example_notes__add-note")).error?.code).toBe(
      -32602,
    );
    // A fragment's endpoint has only its own tools.
    expect(
      (await call(`/fragments/${OTHER}/.well-known/mcp`, "org_example_notes__list-notes")).error
        ?.code,
    ).toBe(-32602);
    const refused = await call("/.well-known/mcp", "org_example_other__ping", "notes");
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.content[0]?.text).toMatch(/forbidden|no grant/);
    const failed = await call("/.well-known/mcp", "org_example_notes__find-note", "all", {
      text: "z",
    });
    expect(failed.result?.isError).toBe(true);
    expect(failed.result?.content[0]?.text).toContain("not-found");
  });

  it("needs a capability, answers unknown methods, and takes no GET", async () => {
    const e = await endpoints();
    expect(
      (await e.answer(post("/.well-known/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })))
        ?.status,
    ).toBe(401);
    const unknown = (await (await e.answer(rpc("/.well-known/mcp", "nope")))?.json()) as {
      error: { code: number };
    };
    expect(unknown.error.code).toBe(-32601);
    const get = await e.answer(
      new Request("http://host/.well-known/mcp", { headers: { authorization: "Bearer all" } }),
    );
    expect(get?.status).toBe(405);
  });
});

describe("relaying", () => {
  it("carries a request and its answer across a message boundary as plain data", async () => {
    const { relayedRequest, requestOf, relayedResponse, responseOf } = await import(
      "../src/index.js"
    );
    const sent = await relayedRequest(post(`/fragments/${NOTES}/notes/count`, { a: 1 }, "all"));
    const copy = structuredClone(JSON.parse(JSON.stringify(sent)));
    const e = await endpoints();
    const answered = await e.answer(requestOf(copy));
    const back = responseOf(structuredClone(await relayedResponse(answered as Response)));
    expect(back.status).toBe(200);
    expect(back.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await back.json()).toEqual({ count: 2 });
    const get = await relayedRequest(new Request("http://host/x", { headers: { a: "b" } }));
    expect(get).toEqual({ method: "GET", url: "http://host/x", headers: [["a", "b"]] });
    expect(responseOf({ status: 202, headers: [], body: "" }).status).toBe(202);
  });
});
