// Seam 1: the broker's port protocol. The test holds the sandbox's end of the MessagePort, through
// the same client the sandbox's runtime uses, and the raw port, as hostile code in the sandbox
// would.
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_GRANT } from "../src/broker.js";
import { NOTEBOOK, setup } from "./helpers.js";

let opened: Awaited<ReturnType<typeof setup>>[] = [];
async function open(options?: Parameters<typeof setup>[0]) {
  const s = await setup(options);
  opened.push(s);
  return s;
}
afterEach(() => {
  for (const s of opened) s.close();
  opened = [];
});

describe("the grant", () => {
  it("is empty by default", async () => {
    const { broker } = await open();
    expect(broker.grant()).toEqual({ commands: [], network: [] });
    expect(EMPTY_GRANT).toEqual({ commands: [], network: [] });
  });
});

describe("commands", () => {
  it("refuses every command while nothing is granted", async () => {
    const { client, notes } = await open();
    await expect(client.call(`${NOTEBOOK}/list-notes`, {})).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(client.call(`${NOTEBOOK}/add-note`, { text: "x" })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(notes).toEqual(["first"]);
  });

  it("passes a granted command and refuses the others", async () => {
    const { broker, client, notes } = await open();
    broker.setGrant({ commands: [`${NOTEBOOK}/list-notes`], network: [] });
    await expect(client.call(`${NOTEBOOK}/list-notes`, {})).resolves.toEqual({
      notes: ["first"],
    });
    await expect(client.call(`${NOTEBOOK}/add-note`, { text: "x" })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(notes).toEqual(["first"]);
  });

  it("refuses a command again once the grant drops it", async () => {
    const { broker, client } = await open();
    broker.setGrant({ commands: [`${NOTEBOOK}/list-notes`], network: [] });
    await client.call(`${NOTEBOOK}/list-notes`, {});
    broker.setGrant(EMPTY_GRANT);
    await expect(client.call(`${NOTEBOOK}/list-notes`, {})).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("never grants a system fragment's command (installing, the vault, security)", async () => {
    const { broker } = await open();
    for (const command of [
      "system.fragments/install",
      "system.profile/read-secret",
      "system.security/issue",
    ])
      expect(() => broker.setGrant({ commands: [command], network: [] })).toThrow(/system/);
    expect(broker.grant()).toEqual(EMPTY_GRANT);
  });

  it("refuses a malformed command id in a grant", async () => {
    const { broker } = await open();
    expect(() => broker.setGrant({ commands: ["no-slash"], network: [] })).toThrow();
  });
});

describe("the folder", () => {
  it("refuses every file operation while no folder is granted", async () => {
    const { client } = await open();
    await expect(client.readFile("hello.txt")).rejects.toMatchObject({ code: "forbidden" });
    await expect(client.listFiles("")).rejects.toMatchObject({ code: "forbidden" });
    await expect(client.writeFile("x.txt", "x")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("reads, lists and writes inside the granted folder, its root being the sandbox's /", async () => {
    const { broker, client, files } = await open();
    broker.setGrant({ folder: "/projects/demo", commands: [], network: [] });
    await expect(client.readFile("hello.txt")).resolves.toBe("hello from the folder");
    await expect(client.readFile("/hello.txt")).resolves.toBe("hello from the folder");
    await client.writeFile("out/result.txt", "written");
    await expect(client.listFiles("/")).resolves.toEqual([
      { name: "hello.txt", kind: "file" },
      { name: "out", kind: "directory" },
    ]);
    const { readText } = await import("@statewalker/webrun-files");
    await expect(readText(files, "/projects/demo/out/result.txt")).resolves.toBe("written");
  });

  it("refuses paths that leave the folder", async () => {
    const { broker, client } = await open();
    broker.setGrant({ folder: "/projects/demo", commands: [], network: [] });
    for (const path of ["../../private/diary.txt", "a/../../x", "..", "a\\..\\..\\b"])
      await expect(client.readFile(path)).rejects.toMatchObject({ code: "forbidden" });
    await expect(client.writeFile("../escape.txt", "x")).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("refuses a folder that is not an absolute path", async () => {
    const { broker } = await open();
    expect(() => broker.setGrant({ folder: "projects", commands: [], network: [] })).toThrow();
    expect(() => broker.setGrant({ folder: "/a/../b", commands: [], network: [] })).toThrow();
  });
});

describe("the network", () => {
  function recordingFetch() {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return new Response("proxied body", { status: 201, headers: { "x-test": "yes" } });
    }) as typeof globalThis.fetch;
    return { seen, fetch };
  }

  it("refuses every request while no origin is granted", async () => {
    const { seen, fetch } = recordingFetch();
    const { client } = await open({ fetch });
    await expect(client.fetch("https://api.example.org/data")).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(seen).toEqual([]);
  });

  it("proxies requests to granted origins only, without credentials or redirects", async () => {
    const { seen, fetch } = recordingFetch();
    const { broker, client } = await open({ fetch });
    broker.setGrant({ commands: [], network: ["https://api.example.org"] });
    const answer = await client.fetch("https://api.example.org/data?q=1", {
      method: "POST",
      headers: [["content-type", "text/plain"]],
      body: new TextEncoder().encode("ping").buffer,
    });
    expect(answer.status).toBe(201);
    expect(new TextDecoder().decode(answer.body)).toBe("proxied body");
    expect(answer.headers).toContainEqual(["x-test", "yes"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.example.org/data?q=1");
    expect(seen[0]?.init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });

    for (const url of [
      "https://other.example.org/",
      "http://api.example.org/data",
      "https://api.example.org:8443/",
      "file:///etc/passwd",
      "not a url",
    ])
      await expect(client.fetch(url)).rejects.toMatchObject({ code: "forbidden" });
    expect(seen).toHaveLength(1);
  });

  it("refuses a network entry that is not an http(s) origin", async () => {
    const { broker } = await open();
    expect(() => broker.setGrant({ commands: [], network: ["ftp://x.org"] })).toThrow();
    expect(() => broker.setGrant({ commands: [], network: ["https://x.org/path"] })).toThrow();
  });
});

describe("what the sandbox sends on the raw port", () => {
  /** One request on the raw port, its reply. */
  function raw(port: MessagePort, message: unknown) {
    return new Promise<{ id: unknown; error?: { code: string } }>((resolve) => {
      const listener = (event: MessageEvent) => {
        port.removeEventListener("message", listener);
        resolve(event.data);
      };
      port.addEventListener("message", listener);
      port.start();
      port.postMessage(message);
    });
  }

  it("refuses unknown operations: there is no install and no secret to ask for", async () => {
    const { port } = await open();
    for (const op of ["install", "secret", "vault", "issue", "__proto__", "constructor"])
      await expect(raw(port, { id: 7, op })).resolves.toMatchObject({
        id: 7,
        error: { code: "unknown-operation" },
      });
  });

  it("refuses malformed requests", async () => {
    const { broker, port } = await open();
    broker.setGrant({
      folder: "/projects/demo",
      commands: [`${NOTEBOOK}/list-notes`],
      network: [],
    });
    await expect(raw(port, { id: 1, op: "call", command: 42 })).resolves.toMatchObject({
      error: { code: "bad-request" },
    });
    await expect(raw(port, { id: 2, op: "files.read", path: {} })).resolves.toMatchObject({
      error: { code: "bad-request" },
    });
  });
});

describe("closing", () => {
  it("revokes the sandbox's capability and refuses everything after", async () => {
    const { broker, client } = await open();
    broker.setGrant({ commands: [`${NOTEBOOK}/list-notes`], network: [] });
    broker.close();
    await expect(client.call(`${NOTEBOOK}/list-notes`, {})).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});
