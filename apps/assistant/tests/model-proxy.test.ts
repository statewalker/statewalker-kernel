// Seam 1 (statewalker/statewalker-root#272): the model proxy, the server half of the model-proxy
// fragment. It holds the provider's key (the env binding MODEL_API_KEY, from the vault) and the
// provider's endpoint (MODEL_ENDPOINT), adds the key to the provider call, and answers only the
// model's step, with the key cut out of anything the provider sends back.
import { describe, expect, it } from "vitest";
// @ts-expect-error: the server half is plain JS, bundled as it is.
import { proxyStep } from "../fragments/model-proxy/server/proxy.js";

// A test value, not shaped like any real key (secret scanners flag those).
const KEY = "plain-test-provider-key";
const ENDPOINT = "https://provider.test/v1/step";
const env = { MODEL_API_KEY: KEY, MODEL_ENDPOINT: ENDPOINT };
const body = {
  messages: [{ role: "user", content: "hello" }],
  tools: [{ id: "a/b", name: "a__b", description: "", action: "read", inputSchema: {} }],
};

const post = (value: unknown, headers: Record<string, string> = {}) =>
  new Request("http://host.test/next", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof value === "string" ? value : JSON.stringify(value),
  });

function provider(answer: (request: Request) => Response | Promise<Response>) {
  const seen: Request[] = [];
  return {
    seen,
    fetch: async (request: Request) => {
      seen.push(request.clone());
      return answer(request);
    },
  };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("the model proxy", () => {
  it("calls the provider's endpoint with the key, and answers its step", async () => {
    const upstream = provider(() => json({ text: "hi" }));
    const response = await proxyStep(post(body), env, upstream.fetch);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "hi" });
    const [sent] = upstream.seen;
    expect(sent?.url).toBe(ENDPOINT);
    expect(sent?.method).toBe("POST");
    expect(sent?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(await sent?.json()).toEqual(body);
  });

  it("forwards only the messages and tools: no header or field of the caller's", async () => {
    const upstream = provider(() => json({ text: "hi" }));
    await proxyStep(
      post(
        { ...body, endpoint: "https://elsewhere.test/" },
        {
          authorization: "Bearer someone-else",
          cookie: "a=b",
        },
      ),
      env,
      upstream.fetch,
    );
    const [sent] = upstream.seen;
    expect(sent?.url).toBe(ENDPOINT);
    expect(sent?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(sent?.headers.has("cookie")).toBe(false);
    expect(Object.keys(await sent?.json())).toEqual(["messages", "tools"]);
  });

  it("never follows a redirect with the key: a redirect is a provider failure", async () => {
    // `manual`, not `error`: workerd refuses `error` ("use manual and check the status").
    const upstream = provider(
      () =>
        new Response(null, { status: 307, headers: { location: "https://elsewhere.test/" } }),
    );
    const response = await proxyStep(post(body), env, upstream.fetch);
    expect(upstream.seen[0]?.redirect).toBe("manual");
    expect(upstream.seen.length).toBe(1);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: "the provider answered 307",
      code: "provider-error",
    });
  });

  it("cuts the key out of what the provider answers", async () => {
    const upstream = provider(() =>
      json({
        text: `your key is ${KEY}!`,
        toolCalls: [{ id: "c1", name: "a__b", input: { text: KEY, nested: [`x${KEY}y`] } }],
        extra: KEY,
      }),
    );
    const response = await proxyStep(post(body), env, upstream.fetch);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toEqual({
      text: "your key is [redacted]!",
      toolCalls: [
        { id: "c1", name: "a__b", input: { text: "[redacted]", nested: ["x[redacted]y"] } },
      ],
    });
  });

  it("answers no-key, without calling anyone, while the key or the endpoint is not set", async () => {
    for (const partial of [{}, { MODEL_API_KEY: KEY }, { MODEL_ENDPOINT: ENDPOINT }]) {
      const upstream = provider(() => json({ text: "hi" }));
      const response = await proxyStep(post(body), partial, upstream.fetch);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "no-key" });
      expect(upstream.seen).toEqual([]);
    }
  });

  it("refuses what is not a model request", async () => {
    const upstream = provider(() => json({ text: "hi" }));
    for (const bad of ["not json", { messages: [] }, { messages: {}, tools: [] }]) {
      const response = await proxyStep(post(bad), env, upstream.fetch);
      expect(response.status).toBe(400);
    }
    const get = await proxyStep(new Request("http://host.test/next"), env, upstream.fetch);
    expect(get.status).toBe(405);
    expect(upstream.seen).toEqual([]);
  });

  it("reports a provider's failure by its status only (its body may echo the key)", async () => {
    const failing = provider(() => new Response(`bad key ${KEY}`, { status: 401 }));
    const response = await proxyStep(post(body), env, failing.fetch);
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toEqual({
      error: "the provider answered 401",
      code: "provider-error",
    });

    const unreachable = provider(() => {
      throw new Error(`connect failed with ${KEY}`);
    });
    const down = await proxyStep(post(body), env, unreachable.fetch);
    expect(down.status).toBe(502);
    expect(await down.text()).not.toContain(KEY);

    const notJson = provider(() => new Response(`<html>${KEY}</html>`));
    const garbled = await proxyStep(post(body), env, notJson.fetch);
    expect(garbled.status).toBe(502);
    expect(await garbled.text()).not.toContain(KEY);
  });
});
