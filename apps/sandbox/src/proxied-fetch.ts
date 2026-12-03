// The sandbox's global `fetch`: every request goes through the broker, which answers only for
// granted origins. Runs inside the sandbox, with no authority of its own.
import type { BrokerClient } from "./broker-client.js";
import type { ProxiedResponse } from "./protocol.js";

/** Statuses whose Response must have no body (the Fetch standard's null body statuses, less 1xx). */
const NULL_BODY = new Set([204, 205, 304]);

/** The global `fetch`, through the broker. */
export function proxiedFetch(broker: BrokerClient): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const body = request.body ? await request.arrayBuffer() : undefined;
    const answer: ProxiedResponse = await broker.fetch(request.url, {
      method: request.method,
      headers: [...request.headers],
      ...(body ? { body } : {}),
    });
    return new Response(NULL_BODY.has(answer.status) ? null : answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: answer.headers as [string, string][],
    });
  };
}
