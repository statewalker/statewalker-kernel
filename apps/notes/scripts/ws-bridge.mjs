// A WebSocket upgrade a server host takes for a server half, bridged to the page's socket with `ws`:
//
//   bridgeUpgrade      node (statewalker-root#532): the fragment host's response; a 101 carrying
//                      CellB's server end (`response.webSocket`, workerd's shape) is bridged, any
//                      other response is written as the HTTP answer and the socket closed;
//   bridgeToUpstream   wrangler and celld (statewalker-platform#121): a socket opened to the server
//                      half's dev server (`ws://…`) is bridged; its refusal is written as the HTTP
//                      answer.
import { STATUS_CODES } from "node:http";
import { WebSocket, WebSocketServer } from "ws";

/** An HTTP answer written on the upgrade's socket, which is then closed. */
function refuse(socket, status, body) {
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n` +
      `content-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
}

/**
 * @param {{ request: import("node:http").IncomingMessage; socket: import("node:stream").Duplex; head: Buffer }} raw
 * @param {Response & { webSocket?: any }} response
 * @returns {Promise<boolean>} true: the socket was answered (taken or refused with a status)
 */
export async function bridgeUpgrade({ request, socket, head }, response) {
  const inner = response.webSocket;
  if (response.status !== 101 || !inner) {
    refuse(socket, response.status, await response.text().catch(() => ""));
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

/**
 * Headers of the page's handshake never sent upstream: this connection's (RFC 9110 §7.6.1), its
 * `host`, and the handshake's own, which `ws` writes for the upstream one (the subprotocols are
 * passed as such).
 */
const NOT_FORWARDED = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "host",
  "content-length",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
]);

/**
 * The page's upgrade bridged to a WebSocket opened to `url` (a server half's dev server), with the
 * page's headers but this connection's, its subprotocols, and `options.headers` (the launch's
 * secret). The page's handshake completes once the upstream one has; a refusal (non-101) is
 * written to the page as its status and body, an upstream that cannot be reached as 502. Either
 * end closing closes the other; only this socket is affected by a failure.
 * @param {{ request: import("node:http").IncomingMessage; socket: import("node:stream").Duplex; head: Buffer }} raw
 * @param {string} url
 * @param {{ headers?: Record<string, string> }} [options]
 * @returns {Promise<boolean>} true: the socket was answered (taken or refused with a status)
 */
export function bridgeToUpstream({ request, socket, head }, url, options = {}) {
  const headers = {};
  for (const [name, value] of Object.entries(request.headers))
    if (value !== undefined && !NOT_FORWARDED.has(name)) headers[name] = value;
  Object.assign(headers, options.headers);
  const protocols = String(request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return new Promise((resolve) => {
    let upstream;
    try {
      upstream = new WebSocket(url, protocols, {
        headers,
        perMessageDeflate: false,
        followRedirects: false,
      });
    } catch (error) {
      refuse(socket, 502, `the server half's dev server could not be reached: ${error?.message}`);
      return resolve(true);
    }
    /** Settled: the page's socket refused, or bridged. */
    let settled = false;
    let bridged = false;
    const settle = () => {
      settled = true;
      resolve(true);
    };
    // The page gone before the bridge: the upstream socket goes too.
    socket.once("close", () => {
      if (!bridged) upstream.terminate();
    });
    upstream.on("error", (error) => {
      if (settled) return;
      refuse(socket, 502, `the server half's dev server could not be reached: ${error?.message}`);
      settle();
    });
    upstream.once("unexpected-response", (_req, res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      const done = () => {
        if (settled) return;
        refuse(socket, res.statusCode ?? 502, body);
        settle();
        upstream.terminate();
      };
      res.once("end", done);
      res.once("error", done);
    });
    upstream.once("open", () => {
      const server = new WebSocketServer({
        noServer: true,
        perMessageDeflate: false,
        handleProtocols: () => upstream.protocol || false,
      });
      // A handshake `ws` refuses (400) destroys the page's socket: the close above ends upstream.
      settle();
      server.handleUpgrade(request, socket, head, (outer) => {
        bridged = true;
        server.close();
        upstream.on("message", (data, isBinary) => {
          if (outer.readyState === outer.OPEN) outer.send(data, { binary: isBinary });
        });
        outer.on("message", (data, isBinary) => {
          if (upstream.readyState === upstream.OPEN) upstream.send(data, { binary: isBinary });
        });
        upstream.on("close", (code, reason) => closeOther(outer, code, reason));
        outer.on("close", (code, reason) => closeOther(upstream, code, reason));
        upstream.on("error", () => outer.terminate());
        outer.on("error", () => upstream.terminate());
      });
    });
  });
}

/** `ws` closed as its peer closed: the same code when it may be sent, and the reason. */
function closeOther(ws, code, reason) {
  if (ws.readyState !== ws.OPEN && ws.readyState !== ws.CONNECTING) return;
  const valid =
    code === 1000 ||
    (code >= 1001 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999);
  try {
    ws.close(valid ? code : 1000, reason.toString());
  } catch {
    ws.terminate();
  }
}

/** A code a peer may send (1005 and 1006 are reserved: no status, abnormal closure). */
const closeCode = (code) => (code === 1005 || code === 1006 || !code ? 1000 : code);
