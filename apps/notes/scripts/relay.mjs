// The relay to the app's open pages on the server launches (statewalker/statewalker-root#260):
// each page holds an event stream (`GET /_launch/endpoints`); a relayed request goes to the page
// that connected last, and waits for its answer (`POST /_launch/endpoints/<id>`).
//
// Liveness (statewalker/statewalker-platform#134). A page that has gone may keep its stream listed
// until the server notices its socket closed, with no bound on when. So the relay pings each page
// every PING_EVERY ms down its stream (`{ id, ping: true }`), and the page acknowledges every
// event it receives, pings and requests alike (`POST /_launch/endpoints/<id>/received`). A page
// not heard from for STALE_AFTER ms is dropped: its stream ended, and each request it holds
// answered at once instead of after RELAY_TIMEOUT:
//
//   - one it never acknowledged goes to the next live page, once (it never ran), or answers 503;
//   - one it acknowledged answers 503: it may have run, so it is not sent again.
//
// A live page keeps acknowledging pings while it works, so a slow answer still gets RELAY_TIMEOUT.
// The acknowledgements reach the relay through the same guards as its other paths (launch.mjs,
// `answerEndpoints`).
import { randomUUID } from "node:crypto";

export const RELAY_TIMEOUT = 30_000;
export const PING_EVERY = 1_000;
export const STALE_AFTER = 3_500;

const text = (body, status) =>
  new Response(body, { status, headers: { "content-type": "text/plain" } });
const noPage = () => text("no page of the app is open to answer this request", 503);

/**
 * @param {{ timeout?: number; pingEvery?: number; staleAfter?: number }} [options]
 */
export function createRelay(options = {}) {
  const { timeout = RELAY_TIMEOUT, pingEvery = PING_EVERY, staleAfter = STALE_AFTER } = options;
  /** The open pages, the last connected last. */
  const pages = [];
  /** The requests sent to a page, by id: their page, whether it received them, how they end. */
  const waiting = new Map();
  const encoder = new TextEncoder();

  /** A page gone: its stream ended, what it holds settled as gone. */
  const drop = (page) => {
    const i = pages.indexOf(page);
    if (i >= 0) pages.splice(i, 1);
    page.close();
    for (const [id, entry] of waiting)
      if (entry.page === page) settle(id, { gone: true, received: entry.received });
  };
  const settle = (id, outcome) => {
    const entry = waiting.get(id);
    if (!entry) return;
    waiting.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(outcome);
  };
  const send = (page, event) => {
    try {
      page.send(event);
      return true;
    } catch {
      drop(page); // its stream closed under it
      return false;
    }
  };
  const pinging = setInterval(() => {
    const now = Date.now();
    for (const page of [...pages]) {
      if (now - page.seen > staleAfter) drop(page);
      else send(page, { id: page.id, ping: true });
    }
  }, pingEvery);
  pinging.unref?.();

  /** The request sent to `page`, settled by its answer, its page going, or the timeout. */
  const deliver = (page, relayed) =>
    new Promise((resolve) => {
      const id = randomUUID();
      const timer = setTimeout(() => settle(id, { timedOut: true }), timeout);
      timer.unref?.();
      waiting.set(id, { page, received: false, resolve, timer });
      send(page, { id, request: relayed });
    });

  return {
    /** `GET /_launch/endpoints`: the page's event stream. */
    stream() {
      let page;
      const body = new ReadableStream({
        start(controller) {
          page = {
            id: randomUUID(),
            seen: Date.now(),
            send: (event) =>
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
            close: () => {
              try {
                controller.close();
              } catch {}
            },
          };
          pages.push(page);
          controller.enqueue(encoder.encode(": connected\n\n"));
        },
        cancel() {
          drop(page);
        },
      });
      return new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        },
      });
    },
    /** `POST /_launch/endpoints/<id>/received`: a page received a ping or a request. */
    received(id) {
      const entry = waiting.get(id);
      const page = entry?.page ?? pages.find((p) => p.id === id);
      if (!page || !pages.includes(page)) return text("no such request waits", 404);
      page.seen = Date.now();
      if (entry) entry.received = true;
      return new Response(null, { status: 204 });
    },
    /** `POST /_launch/endpoints/<id>`: a page's answer. */
    async answer(id, request) {
      const entry = waiting.get(id);
      if (!entry) return text("no such request waits", 404);
      const response = await request.json();
      entry.page.seen = Date.now();
      settle(id, { response });
      return new Response(null, { status: 204 });
    },
    /** A request for the shell, answered by an open page. */
    async relay(request) {
      const body =
        request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
      const relayed = {
        method: request.method,
        url: request.url,
        headers: [...request.headers],
        ...(body !== "" ? { body } : {}),
      };
      // Once more on the next page when the first went away before receiving it.
      for (let attempt = 0; attempt < 2; attempt++) {
        const page = pages[pages.length - 1];
        if (!page) return noPage();
        const outcome = await deliver(page, relayed);
        if (outcome.timedOut) return text("the page did not answer in time", 504);
        if (outcome.closed) return noPage();
        if (outcome.gone && outcome.received)
          return text("the page answering this request went away", 503);
        if (outcome.gone) continue;
        const { response } = outcome;
        const empty = response.status === 202 || response.status === 204;
        return new Response(empty && response.body === "" ? null : response.body, {
          status: response.status,
          headers: response.headers,
        });
      }
      return noPage();
    },
    /** Every stream ended, every waiting request answered 503. */
    close() {
      clearInterval(pinging);
      for (const page of pages.splice(0)) page.close();
      for (const id of [...waiting.keys()]) settle(id, { closed: true });
    },
  };
}
