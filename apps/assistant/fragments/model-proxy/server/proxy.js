// The model proxy (statewalker/statewalker-root#272), free of any runtime import so that it is
// tested on its own (tests/model-proxy.test.ts):
//
//   POST /next { messages, tools } → 200 { text?, toolCalls? }
//                                  → 409 { error, code: "no-key" }          key or endpoint not set
//                                  → 400 { error, code: "invalid-request" }
//                                  → 502 { error, code: "provider-error" }  the provider failed
//
// The provider's key (MODEL_API_KEY) and endpoint (MODEL_ENDPOINT) are env bindings, from the
// user's vault (statewalker/statewalker-root#265). The proxy posts `{ messages, tools }` to the
// endpoint with `Authorization: Bearer <key>`, and forwards nothing else of the caller's: no
// header, no other field, so the caller cannot send the key elsewhere. It never follows a redirect
// (the key would go with it): `redirect: "manual"` (workerd refuses `error`), and a 3xx is a failure; answers a provider's failure by its status alone (its body may echo
// the key), and cuts the key out of the step it answers, so a provider that echoes it back gives
// the agent `[redacted]`.

export const REDACTED = "[redacted]";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const fail = (status, code, error) => json({ error, code }, status);

/** `value` with every occurrence of `key` in its strings replaced by `[redacted]`. */
function redact(value, key) {
  if (typeof value === "string") return value.split(key).join(REDACTED);
  if (Array.isArray(value)) return value.map((item) => redact(item, key));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, key)]));
  return value;
}

/**
 * Answer one model step through the provider.
 * @param {Request} request the caller's: `POST { messages, tools }`
 * @param {Record<string, unknown>} env the server half's bindings
 * @param {(request: Request) => Promise<Response>} [upstream] how to reach the provider
 */
export async function proxyStep(request, env, upstream = (r) => fetch(r)) {
  if (request.method !== "POST") return fail(405, "invalid-request", "POST a model request");
  const key = env.MODEL_API_KEY;
  const endpoint = env.MODEL_ENDPOINT;
  if (typeof key !== "string" || !key || typeof endpoint !== "string" || !endpoint)
    return fail(409, "no-key", "no provider key and endpoint are set in the vault");
  const body = await request.json().catch(() => undefined);
  if (!body || !Array.isArray(body.messages) || !Array.isArray(body.tools))
    return fail(400, "invalid-request", "a model request is { messages: [...], tools: [...] }");

  let response;
  try {
    response = await upstream(
      new Request(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ messages: body.messages, tools: body.tools }),
        redirect: "manual",
      }),
    );
  } catch {
    return fail(502, "provider-error", "the provider could not be reached");
  }
  if (!response.ok) return fail(502, "provider-error", `the provider answered ${response.status}`);
  const answer = await response.json().catch(() => undefined);
  if (!answer || typeof answer !== "object" || Array.isArray(answer))
    return fail(502, "provider-error", "the provider's answer is not JSON");
  const step = redact(answer, key);
  return json({
    ...(step.text !== undefined ? { text: step.text } : {}),
    ...(step.toolCalls !== undefined ? { toolCalls: step.toolCalls } : {}),
  });
}
