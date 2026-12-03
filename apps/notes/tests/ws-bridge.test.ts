// The node launch's upgrade path (statewalker/statewalker-root#532), merge gate pass 1 on
// statewalker/statewalker-platform#120: a malformed upgrade must not take the server down, and a
// handshake `ws` refuses must not leave the fragment DO's socket accepted with no peer.
import { mkdtempSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serveStatic } from "../scripts/static-server.mjs";
import { bridgeUpgrade } from "../scripts/ws-bridge.mjs";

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
      upgrade: async (_request: Request, rawUpgrade: Parameters<typeof bridgeUpgrade>[0]) => {
        const response = { status: 101, webSocket: inner, headers: new Headers() };
        return bridgeUpgrade(rawUpgrade, response as never);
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
