// The proxy model (statewalker/statewalker-root#272): a session's model that asks a model proxy
// over HTTP. It carries no credential of its own: the proxy, on the host's side, holds the key.
import { describe, expect, it } from "vitest";
import { createProxyModel, type ModelRequest } from "../src/index.js";

const request: ModelRequest = {
  messages: [{ role: "user", content: "hello" }],
  tools: [
    {
      id: "org.example.todos/list-todos",
      name: "org_example_todos__list-todos",
      description: "List",
      action: "read",
      inputSchema: { type: "object", additionalProperties: false },
    },
  ],
};

function recorder(answer: () => Response) {
  const seen: Request[] = [];
  return {
    seen,
    fetch: async (input: Request) => {
      seen.push(input);
      return answer();
    },
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("createProxyModel", () => {
  it("posts the messages and tools to the proxy, and returns its step", async () => {
    const proxy = recorder(() => json({ text: "hi" }));
    const model = createProxyModel({ url: "https://host.test/proxy/next", fetch: proxy.fetch });
    expect(model.id).toBe("proxy");
    await expect(model.next(request)).resolves.toEqual({ text: "hi" });
    const [sent] = proxy.seen;
    expect(sent?.method).toBe("POST");
    expect(sent?.url).toBe("https://host.test/proxy/next");
    expect(sent?.headers.get("content-type")).toBe("application/json");
    expect(await sent?.json()).toEqual({ messages: request.messages, tools: request.tools });
  });

  it("sends no credential: no authorization header, no cookies", async () => {
    const proxy = recorder(() => json({ text: "hi" }));
    await createProxyModel({ url: "https://host.test/next", fetch: proxy.fetch }).next(request);
    const [sent] = proxy.seen;
    expect(sent?.headers.has("authorization")).toBe(false);
    expect(sent?.credentials).toBe("omit");
  });

  it("returns tool calls", async () => {
    const toolCalls = [{ id: "c1", name: "org_example_todos__list-todos", input: {} }];
    const proxy = recorder(() => json({ toolCalls }));
    const model = createProxyModel({ url: "https://host.test/next", fetch: proxy.fetch });
    await expect(model.next(request)).resolves.toEqual({ toolCalls });
  });

  it("refuses an answer that is not a step", async () => {
    for (const body of [null, [], { text: 1 }, { toolCalls: [{ id: "c1" }] }, { toolCalls: {} }]) {
      const model = createProxyModel({
        url: "https://host.test/next",
        fetch: recorder(() => json(body)).fetch,
      });
      await expect(model.next(request)).rejects.toThrow(/not a model step/);
    }
  });

  it("reports the proxy's refusal by its error, not its body", async () => {
    const model = createProxyModel({
      url: "https://host.test/next",
      fetch: recorder(() => json({ error: "no provider key is set", code: "no-key" }, 409)).fetch,
    });
    await expect(model.next(request)).rejects.toThrow("the model proxy: no provider key is set");
  });

  it("passes the turn's signal, so closing the session aborts the call", async () => {
    const proxy = recorder(() => json({ text: "hi" }));
    const controller = new AbortController();
    const model = createProxyModel({ url: "https://host.test/next", fetch: proxy.fetch });
    await model.next({ ...request, signal: controller.signal });
    controller.abort();
    expect(proxy.seen[0]?.signal.aborted).toBe(true);
  });
});
