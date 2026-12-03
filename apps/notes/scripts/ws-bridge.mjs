// A WebSocket upgrade a server host answers with a fragment host's response (statewalker-root#532):
// a 101 carrying CellB's server end (`response.webSocket`, workerd's shape) is bridged to the
// page's socket with `ws`; any other response is written as the HTTP answer and the socket closed.
import { STATUS_CODES } from "node:http";
import { WebSocketServer } from "ws";

/**
 * @param {{ request: import("node:http").IncomingMessage; socket: import("node:stream").Duplex; head: Buffer }} raw
 * @param {Response & { webSocket?: any }} response
 * @returns {Promise<boolean>} true: the socket was answered (taken or refused with a status)
 */
export async function bridgeUpgrade({ request, socket, head }, response) {
  const inner = response.webSocket;
  if (response.status !== 101 || !inner) {
    const body = await response.text().catch(() => "");
    socket.end(
      `HTTP/1.1 ${response.status} ${STATUS_CODES[response.status] ?? ""}\r\n` +
        `content-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    );
    return true;
  }
  const protocol = response.headers.get("sec-websocket-protocol");
  const server = new WebSocketServer({
    noServer: true,
    handleProtocols: () => protocol ?? false,
  });
  // Accepted only once `ws` completes the handshake: a handshake it refuses (400) closes the
  // DO's socket instead of leaving it accepted with no peer.
  let upgraded = false;
  socket.once("close", () => {
    if (upgraded) return;
    server.close();
    try {
      inner.close(1011, "the upgrade failed");
    } catch {
      // not open
    }
  });
  server.handleUpgrade(request, socket, head, (outer) => {
    upgraded = true;
    inner.accept();
    inner.addEventListener("message", (event) => {
      if (outer.readyState === outer.OPEN) outer.send(event.data);
    });
    inner.addEventListener("close", (event) => {
      if (outer.readyState === outer.OPEN || outer.readyState === outer.CONNECTING)
        outer.close(closeCode(event.code), event.reason);
    });
    inner.addEventListener("error", () => outer.terminate());
    outer.on("message", (data, isBinary) => {
      try {
        inner.send(isBinary ? new Uint8Array(/** @type {Buffer} */ (data)) : data.toString());
      } catch {
        outer.terminate();
      }
    });
    outer.on("close", (code, reason) => {
      try {
        inner.close(closeCode(code), reason.toString());
      } catch {
        // closed already
      }
    });
    outer.on("error", () => outer.terminate());
    server.close();
  });
  return true;
}

/** A code a peer may send (1005 and 1006 are reserved: no status, abnormal closure). */
const closeCode = (code) => (code === 1005 || code === 1006 || !code ? 1000 : code);
