// The endpoints' relay of the server launches (scripts/relay.mjs), statewalker/statewalker-platform#134:
// a page that has gone is dropped within a bound (it stops acknowledging the relay's pings), and a
// request sent to it does not wait out the relay's timeout: it goes to the next live page, or
// answers 503. A live page that is slow to answer keeps the full timeout. Fake timers: no test
// waits for real time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRelay, PING_EVERY, RELAY_TIMEOUT, STALE_AFTER } from "../scripts/relay.mjs";

type Relay = ReturnType<typeof createRelay>;
interface Event {
  id: string;
  ping?: true;
  request?: { method: string; url: string };
}

/**
 * A page holding the relay's event stream. `acks`: it acknowledges what it receives (a live page
 * does; a gone page whose socket the server has not seen close does not). `answer`: the body it
 * answers requests with, after `delay` ms; none, it never answers.
 */
function page(relay: Relay, options: { acks?: boolean; answer?: string; delay?: number } = {}) {
  const { acks = true, answer, delay = 0 } = options;
  const reader = (relay.stream().body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const state = { closed: false, requests: [] as Event[], acking: acks };
  let buffer = "";
  const onEvent = (event: Event) => {
    if (event.request) state.requests.push(event);
    if (state.acking) relay.received(event.id);
    if (event.request && answer !== undefined)
      setTimeout(() => {
        const body = JSON.stringify({ status: 200, headers: [], body: answer });
        void relay.answer(event.id, new Request("http://127.0.0.1/", { method: "POST", body }));
      }, delay);
  };
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value);
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const chunk = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (chunk.startsWith("data: ")) onEvent(JSON.parse(chunk.slice(6)));
      }
    }
    state.closed = true;
  })();
  return { state, cancel: () => reader.cancel() };
}

/** A relayed request, its outcome observable before it is awaited. */
function send(relay: Relay) {
  const outcome: { response?: Response } = {};
  const promise = relay
    .relay(new Request("http://127.0.0.1/fragments/.well-known/index.json"))
    .then((response) => {
      outcome.response = response;
      return response;
    });
  return { outcome, promise };
}

let relay: Relay;
beforeEach(() => {
  vi.useFakeTimers();
  relay = createRelay();
});
afterEach(() => {
  relay.close();
  vi.useRealTimers();
});

describe("the endpoints' relay", () => {
  it("bounds a gone page's stay within 5 s", () => {
    expect(STALE_AFTER + PING_EVERY).toBeLessThanOrEqual(5_000);
  });

  it("answers 503 at once with no page", async () => {
    const { promise } = send(relay);
    expect((await promise).status).toBe(503);
  });

  it("drops a page that stops acknowledging within 5 s, ending its stream", async () => {
    const gone = page(relay, { acks: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(gone.state.closed).toBe(true);
  });

  it("keeps a page that acknowledges, however long", async () => {
    const live = page(relay);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(live.state.closed).toBe(false);
  });

  it("answers 503 for a request sent to a page that has gone, within 6 s, not after the timeout", async () => {
    page(relay, { acks: false });
    const { outcome, promise } = send(relay);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(outcome.response?.status).toBe(503);
    expect(await (await promise).text()).toMatch(/no page of the app is open/);
  });

  it("sends a request a gone page never received to the next live page, once", async () => {
    const live = page(relay, { answer: "from the live page" });
    const gone = page(relay, { acks: false }); // connected last: the relay picks it first
    const { outcome, promise } = send(relay);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(gone.state.requests).toHaveLength(1);
    expect(live.state.requests).toHaveLength(1);
    expect(outcome.response?.status).toBe(200);
    expect(await (await promise).text()).toBe("from the live page");
  });

  it("answers 503 for a request the gone page had received, without sending it again", async () => {
    const live = page(relay, { answer: "from the live page" });
    const gone = page(relay); // acknowledges the request, then goes before answering
    const { outcome, promise } = send(relay);
    await vi.advanceTimersByTimeAsync(0);
    expect(gone.state.requests).toHaveLength(1);
    gone.state.acking = false;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(outcome.response?.status).toBe(503);
    expect(await (await promise).text()).toMatch(/went away/);
    expect(live.state.requests).toHaveLength(0);
  });

  it("drops a page whose stream the server sees close at once", async () => {
    const gone = page(relay);
    await gone.cancel();
    const { promise } = send(relay);
    expect((await promise).status).toBe(503);
  });

  it("gives a live page that answers after 8 s its answer", async () => {
    page(relay, { answer: "slow but there", delay: 8_000 });
    const { outcome, promise } = send(relay);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(outcome.response).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(outcome.response?.status).toBe(200);
    expect(await (await promise).text()).toBe("slow but there");
  });

  it("keeps the timeout for a live page that never answers (504)", async () => {
    page(relay);
    const { outcome, promise } = send(relay);
    await vi.advanceTimersByTimeAsync(RELAY_TIMEOUT - 1_000);
    expect(outcome.response).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await promise).status).toBe(504);
  });

  it("close() ends every stream and answers what waits", async () => {
    const a = page(relay);
    const b = page(relay);
    const { promise } = send(relay);
    await vi.advanceTimersByTimeAsync(0);
    relay.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.state.closed && b.state.closed).toBe(true);
    expect((await promise).status).toBe(503);
  });

  it("refuses an acknowledgement or an answer for nothing that waits (404)", async () => {
    expect(relay.received("nothing").status).toBe(404);
    const answer = await relay.answer(
      "nothing",
      new Request("http://127.0.0.1/", { method: "POST", body: "{}" }),
    );
    expect(answer.status).toBe(404);
  });
});
