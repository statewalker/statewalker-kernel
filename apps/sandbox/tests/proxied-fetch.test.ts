// The sandbox's global `fetch`: each request goes to the broker, its answer becomes a Response.
import { describe, expect, it } from "vitest";
import type { BrokerClient } from "../src/broker-client.js";
import type { ProxiedResponse } from "../src/protocol.js";
import { proxiedFetch } from "../src/proxied-fetch.js";

/** A broker client answering every fetch with `status` and a body. */
function brokerAnswering(status: number) {
  const seen: { url: string; method?: string }[] = [];
  const client = {
    fetch: async (url: string, init?: { method?: string }) => {
      seen.push({ url, ...(init?.method ? { method: init.method } : {}) });
      return {
        status,
        statusText: "",
        headers: [["x-test", "yes"]],
        body: new TextEncoder().encode("body").buffer,
      } satisfies ProxiedResponse;
    },
  } as unknown as BrokerClient;
  return { client, seen };
}

describe("the proxied fetch", () => {
  it("answers with the broker's response", async () => {
    const { client, seen } = brokerAnswering(201);
    const response = await proxiedFetch(client)("https://api.example.org/x", { method: "POST" });
    expect(response.status).toBe(201);
    expect(response.headers.get("x-test")).toBe("yes");
    await expect(response.text()).resolves.toBe("body");
    expect(seen).toEqual([{ url: "https://api.example.org/x", method: "POST" }]);
  });

  it("answers a null-body status (204, 205, 304) without a body, instead of throwing", async () => {
    for (const status of [204, 205, 304]) {
      const response = await proxiedFetch(brokerAnswering(status).client)("https://a.example.org/");
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    }
  });
});
