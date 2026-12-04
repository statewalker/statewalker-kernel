// The launches' upgrade paths.
//
// node (statewalker/statewalker-root#532), merge gate pass 1 on statewalker/statewalker-platform#120:
// a malformed upgrade must not take the server down, and a handshake `ws` refuses must not leave
// the fragment DO's socket accepted with no peer.
//
// wrangler and celld (statewalker/statewalker-platform#121): the page's socket bridged to a socket
// to the server half's dev server, here a stub `ws` server: it carries the launch's secret and the
// page's subprotocols, not this connection's headers; messages and closes go both ways; a refusal
// reaches the page as its status; a failing upstream closes only that socket.
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { serveStatic } from "../scripts/static-server.mjs";
import { bridgeToUpstream, bridgeUpgrade } from "../scripts/ws-bridge.mjs";

/** Writes a raw request to the server and resolves with what it answers before closing. */
function raw(url: string, text: string): Promise<string> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect(Number(port), hostname, () => socket.write(text));
    let answer = "";
    socket.on("data", (chunk) => {
      answer += chunk.toString();
    });
    socket.on("close", () => resolve(answer));
    socket.on("error", () => resolve(answer));
  });
}

describe("the node launch's upgrade path", () => {
  it("survives an upgrade with a malformed Host, and keeps serving", async () => {
    const server = await serveStatic(mkdtempSync(join(tmpdir(), "ws-bridge-")), 0, {
      upgrade: async () => false,
    });
    try {
      await raw(
        server.url,
        "GET /fragments/x/ws HTTP/1.1\r\nHost: [bad\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
      const res = await fetch(server.url);
      expect(res.status).toBe(404); // an empty folder: still answering
    } finally {
      await server.close();
    }
  });

  it("closes the DO's socket when ws refuses the handshake (no Sec-WebSocket-Key)", async () => {
    let accepted = false;
    let closed = false;
    const inner = {
      accept() {
        accepted = true;
      },
      close() {
        closed = true;
      },
      addEventListener() {},
      send() {},
    };
    const server = await serveStatic(mkdtempSync(join(tmpdir(), "ws-bridge-")), 0, {
      upgrade: async (_request, rawUpgrade) => {
        const response = { status: 101, webSocket: inner, headers: new Headers() };
        return bridgeUpgrade(rawUpgrade, response);
      },
    });
    try {
      const answer = await raw(
        server.url,
        "GET /fragments/x/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
      expect(answer).toMatch(/^HTTP\/1\.1 400/);
      await new Promise((r) => setTimeout(r, 50));
      expect(accepted && !closed).toBe(false);
    } finally {
      await server.close();
    }
  });
});

/** A stub dev server: a `ws` server taking upgrades with the secret, refusing others (403). */
async function stubUpstream(secret: string) {
  const handshakes: IncomingMessage[] = [];
  const sockets: WebSocket[] = [];
  const http = createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (p) => [...p][0] ?? false });
  http.on("upgrade", (req, socket, head) => {
    handshakes.push(req);
    if (req.headers["x-launch-secret"] !== secret) {
      const body = "this Worker answers only its launch server";
      socket.end(
        `HTTP/1.1 403 Forbidden\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
      );
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary })); // echo
    });
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const address = http.address() as { port: number };
  return {
    base: `ws://127.0.0.1:${address.port}`,
    handshakes,
    sockets,
    close: () =>
      new Promise<void>((done) => {
        for (const ws of sockets) ws.terminate();
        http.closeAllConnections();
        http.close(() => done());
      }),
  };
}

/** The page's socket: open, or the status the server refused it with. */
function client(url: string, options: { protocols?: string[]; headers?: Record<string, string> }) {
  const ws = new WebSocket(url, options.protocols ?? [], { headers: options.headers });
  return new Promise<{ ws: WebSocket } | { status: number; body: string }>((resolve, reject) => {
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    ws.once("error", reject);
  });
}

const next = <T>(emitter: WebSocket, event: string) =>
  new Promise<T>((resolve) => emitter.once(event, (...args: unknown[]) => resolve(args as T)));

/** A valid handshake key (16 bytes, base64), made here rather than written out. */
const KEY = Buffer.from("a sample nonce!!").toString("base64");

describe("the wrangler and celld launches' upgrade path", () => {
  const SECRET = "the-launch-secret";
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    // The upstream first: its sockets closing close the bridged ones, which the server waits for.
    for (const close of cleanup.splice(0)) await close();
  });

  /** The app's server, bridging fragment upgrades to `upstream` with `secret`. */
  async function serve(upstreamBase: string, secret = SECRET) {
    const server = await serveStatic(mkdtempSync(join(tmpdir(), "ws-upstream-")), 0, {
      upgrade: async (request, rawUpgrade) => {
        const { pathname, search } = new URL(request.url);
        if (!pathname.startsWith("/fragments/")) return false;
        return bridgeToUpstream(rawUpgrade, `${upstreamBase}${pathname}${search}`, {
          headers: { "x-launch-secret": secret },
        });
      },
    });
    cleanup.push(() => server.close());
    return { ...server, ws: server.url.replace(/^http/, "ws") };
  }

  it("opens the upstream socket with the secret and the page's subprotocols, not its connection's headers", async () => {
    const upstream = await stubUpstream(SECRET);
    cleanup.push(upstream.close);
    const app = await serve(upstream.base);
    const opened = await client(`${app.ws}fragments/x/_lunora/ws?shard=1`, {
      protocols: ["lunora.v1", "other"],
      headers: { cookie: "a=b", "keep-alive": "timeout=5", "proxy-authorization": "Basic x" },
    });
    if (!("ws" in opened)) throw new Error(`refused: ${opened.status} ${opened.body}`);
    opened.ws.close();
    expect(opened.ws.protocol).toBe("lunora.v1");
    const [handshake] = upstream.handshakes;
    expect(handshake?.url).toBe("/fragments/x/_lunora/ws?shard=1");
    expect(handshake?.headers["x-launch-secret"]).toBe(SECRET);
    expect(handshake?.headers["sec-websocket-protocol"]?.split(/, */)).toEqual([
      "lunora.v1",
      "other",
    ]);
    expect(handshake?.headers.cookie).toBe("a=b");
    expect(handshake?.headers["keep-alive"]).toBeUndefined();
    expect(handshake?.headers["proxy-authorization"]).toBeUndefined();
    expect(handshake?.headers.host).toBe(new URL(upstream.base).host);
  });

  it("relays text and binary messages both ways", async () => {
    const upstream = await stubUpstream(SECRET);
    cleanup.push(upstream.close);
    const app = await serve(upstream.base);
    const opened = await client(`${app.ws}fragments/x/ws`, {});
    if (!("ws" in opened)) throw new Error(`refused: ${opened.status}`);
    const { ws } = opened;
    ws.send("hello");
    const [text, textBinary] = await next<[Buffer, boolean]>(ws, "message");
    expect([text.toString(), textBinary]).toEqual(["hello", false]);
    ws.send(new Uint8Array([1, 2, 3]));
    const [bytes, isBinary] = await next<[Buffer, boolean]>(ws, "message");
    expect([[...bytes], isBinary]).toEqual([[1, 2, 3], true]);
    ws.close();
  });

  it("closes the upstream socket when the page closes, and the page's when the upstream closes", async () => {
    const upstream = await stubUpstream(SECRET);
    cleanup.push(upstream.close);
    const app = await serve(upstream.base);

    const first = await client(`${app.ws}fragments/x/ws`, {});
    if (!("ws" in first)) throw new Error("refused");
    await expect.poll(() => upstream.sockets.length).toBe(1);
    const upstreamClosed = next<[number]>(upstream.sockets[0] as WebSocket, "close");
    first.ws.close(4001, "page leaves");
    expect((await upstreamClosed)[0]).toBe(4001);

    const second = await client(`${app.ws}fragments/x/ws`, {});
    if (!("ws" in second)) throw new Error("refused");
    await expect.poll(() => upstream.sockets.length).toBe(2);
    const pageClosed = next<[number]>(second.ws, "close");
    (upstream.sockets[1] as WebSocket).close(4002, "server half leaves");
    expect((await pageClosed)[0]).toBe(4002);
  });

  it("relays an upstream refusal as its status and body; the server keeps serving", async () => {
    const upstream = await stubUpstream(SECRET);
    cleanup.push(upstream.close);
    const app = await serve(upstream.base, "a wrong secret");
    const refused = await client(`${app.ws}fragments/x/ws`, {});
    expect(refused).toEqual({ status: 403, body: "this Worker answers only its launch server" });
    expect((await fetch(app.url)).status).toBe(404); // still answering
  });

  it("answers 502 when the upstream cannot be reached, closing only that socket", async () => {
    const upstream = await stubUpstream(SECRET);
    const gone = upstream.base;
    await upstream.close();
    const app = await serve(gone);
    const refused = await client(`${app.ws}fragments/x/ws`, {});
    expect(refused).toMatchObject({ status: 502 });
    expect((await fetch(app.url)).status).toBe(404);
  });

  it("survives an upgrade with a malformed Host, and does not open the upstream", async () => {
    const upstream = await stubUpstream(SECRET);
    cleanup.push(upstream.close);
    const app = await serve(upstream.base);
    await raw(
      app.url,
      `GET /fragments/x/ws HTTP/1.1\r\nHost: [bad\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${KEY}\r\n\r\n`,
    );
    expect((await fetch(app.url)).status).toBe(404);
    expect(upstream.handshakes).toHaveLength(0);
  });

  it("closes the upstream socket when the page's handshake is refused (no Sec-WebSocket-Key)", async () => {
    const upstream = await stubUpstream(SECRET);
    cleanup.push(upstream.close);
    const app = await serve(upstream.base);
    const answer = await raw(
      app.url,
      "GET /fragments/x/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n",
    );
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    await expect.poll(() => upstream.sockets.every((s) => s.readyState === s.CLOSED)).toBe(true);
  });
});
