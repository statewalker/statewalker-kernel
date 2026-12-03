// Seam 2 (statewalker/statewalker-root#272, its acceptance criteria): a provider key the user stores
// in the vault is used by the model proxy (the model-proxy fragment's server half) to call the
// provider; the agent, its tools and its session never see the value. In the launch configuration
// `browser`, where the host gives server halves their own secrets from the vault
// (statewalker/statewalker-root#265). The provider is a fake one, an HTTP server in this process
// that records what it receives and answers like the fake model. Each test opens a new context.
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";

const DIST = resolve(import.meta.dirname, "..", "dist");
const PROXY = "org.statewalker.model-proxy";
const ADD = "org.statewalker.todos/add-todo";
// A test value, not shaped like any real key (secret scanners flag those).
const KEY = "plain-test-provider-key";
const PASSWORD = "a long test password";

/** What the fake provider received: each request's authorization header and body. */
interface Received {
  readonly authorization: string | undefined;
  readonly body: {
    messages: { role: string; content?: string; name?: string }[];
    tools: { id: string; name: string }[];
  };
}

let received: Received[] = [];
let provider: Server;
let endpoint: string;

const readBody = (request: IncomingMessage) =>
  new Promise<string>((done, failed) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      text += chunk;
    });
    request.on("end", () => done(text));
    request.on("error", failed);
  });

/**
 * The fake provider. Like the fake model: `call <tool identity> [<json>]` answers that tool call,
 * a tool result answers `Provider: <tool name>: <result>`; `leak` echoes the authorization header it
 * got (as a misbehaving provider might), anything else `Provider says: <text>`. CORS lets the shard
 * worker (another origin) call it.
 */
function startProvider(): Promise<void> {
  provider = createServer(async (request, response) => {
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-headers", "authorization, content-type");
    response.setHeader("access-control-allow-methods", "POST");
    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }
    const body = JSON.parse(await readBody(request)) as Received["body"];
    received.push({ authorization: request.headers.authorization, body });
    const last = body.messages.at(-1);
    let step: unknown;
    if (last?.role === "tool") step = { text: `Provider: ${last.name}: ${last.content}` };
    else {
      const text = (last?.content ?? "").trim();
      const call = /^call\s+(\S+)(?:\s+([\s\S]*))?$/.exec(text);
      const tool = call && body.tools.find((t) => t.id === call[1]);
      if (tool)
        step = {
          toolCalls: [
            { id: `p-${received.length}`, name: tool.name, input: JSON.parse(call[2] ?? "{}") },
          ],
        };
      else if (text === "leak")
        step = { text: `I was called with ${request.headers.authorization}` };
      else step = { text: `Provider says: ${text}` };
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(step));
  });
  return new Promise((done) =>
    provider.listen(0, "127.0.0.1", () => {
      endpoint = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1/step`;
      done();
    }),
  );
}

let browser: Browser;
let app: Launched;
beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html"))) {
    throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/assistant first`);
  }
  await startProvider();
  browser = await chromium.launch();
  app = await launch("browser");
}, 120_000);
afterAll(async () => {
  await browser?.close();
  await app?.close();
  await new Promise((done) => provider?.close(done));
});
beforeEach(() => {
  received = [];
});

/** What the page sent to the model proxy and what it answered, to check for the key. */
interface ProxyTraffic {
  readonly sent: string[];
  readonly answered: string[];
}

/** Run `body` on the app in a new context, its server halves started; fails on any page error. */
async function withPage(body: (page: Page, traffic: ProxyTraffic) => Promise<void>) {
  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors: string[] = [];
  const traffic: ProxyTraffic = { sent: [], answered: [] };
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (!request.url().includes(`/fragments/${PROXY}/`)) return;
    traffic.sent.push(JSON.stringify(request.headers()), request.postData() ?? "");
  });
  page.on("response", async (response) => {
    if (!response.url().includes(`/fragments/${PROXY}/`)) return;
    traffic.answered.push(await response.text().catch(() => ""));
  });
  try {
    await page.goto(app.url);
    await page.getByTestId("chat").waitFor();
    await page.waitForFunction(() => window.fragmentServers !== undefined);
    await body(page, traffic);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

const activity = (page: Page, name: string) =>
  page.getByTestId("activitybar").getByRole("button", { name, exact: true });
const chat = (page: Page) => page.getByTestId("chat");

async function createVault(page: Page) {
  await activity(page, "Vault").click();
  const view = page.getByTestId("vault-view");
  await page.locator('[data-testid="vault-view"][data-status="absent"]').waitFor();
  await view.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await view.getByLabel("Password again").fill(PASSWORD);
  await view.getByRole("button", { name: "Create the vault" }).click();
  await page.locator('[data-testid="vault-view"][data-status="unlocked"]').waitFor();
}

/** Enter one of model-proxy's secrets in the settings view, as the user does. */
async function enterSecret(page: Page, name: string, label: string, value: string) {
  await activity(page, "Settings").click();
  const card = page.locator(`[data-testid="settings-secrets"][data-fragment="${PROXY}"]`);
  const row = card.locator(`[data-secret="${name}"]`);
  await row.getByLabel(label).fill(value);
  await row.getByRole("button", { name: "Save" }).click();
  await card.locator(`[data-secret="${name}"][data-set="true"]`).waitFor();
}

/** Back to the chat, send a message, and wait for the turn to end: the last reply. */
async function ask(page: Page, text: string): Promise<string> {
  await activity(page, "Chat").click();
  const before = await chat(page).locator('[data-type="assistant"]').count();
  await chat(page).getByRole("textbox", { name: "Message" }).fill(text);
  await chat(page).getByRole("button", { name: "Send" }).click();
  await chat(page).locator('[data-type="assistant"]').nth(before).waitFor();
  await page.waitForFunction(() => !window.platform.agents.sessions()[0]?.busy());
  return chat(page).locator('[data-type="assistant"]').last().innerText();
}

describe("a provider key in the vault, used through the model proxy only", () => {
  it("without a key, the session runs on the fake model and no provider is called", async () => {
    await withPage(async (page) => {
      await expect(ask(page, "hello")).resolves.toBe("Agent: You said: hello");
      expect(received).toEqual([]);
    });
  });

  it("the proxy calls the provider with the stored key; the agent never sees it", async () => {
    await withPage(async (page, traffic) => {
      await page.evaluate(() =>
        window.platform.security.setPolicy({ actions: { read: "allow", write: "allow" } }),
      );
      await createVault(page);
      await enterSecret(page, "MODEL_ENDPOINT", "Model provider endpoint", endpoint);
      await enterSecret(page, "MODEL_API_KEY", "Model provider key", KEY);

      // A turn with a tool call: the provider answers both steps, each called with the key.
      const reply = await ask(page, `call ${ADD} {"text":"milk"}`);
      expect(reply).toMatch(/^Agent: Provider: org_statewalker_todos__add-todo: /);
      expect(received.length).toBe(2);
      for (const request of received) expect(request.authorization).toBe(`Bearer ${KEY}`);
      // The tool ran as the agent, through the bus.
      const todos = await page.evaluate(() =>
        window.platform.commands.call<{ items: string[] }>("org.statewalker.todos/list-todos"),
      );
      expect(todos.items).toEqual(["milk"]);

      // A provider that echoes the key: the proxy cuts it out before the agent gets the step.
      await expect(ask(page, "leak")).resolves.toBe("Agent: I was called with Bearer [redacted]");

      // The agent asks the workbench for its context (get-context, a read tool), through the
      // provider like any call: its answer is a tool result in the session.
      await expect(ask(page, "call system.workbench/get-context")).resolves.toMatch(
        /^Agent: Provider: system_workbench__get-context: /,
      );

      // The key is nowhere the agent reaches: the session's events (tool inputs and outputs,
      // get-context's answer included), its tools, the messages the provider got from the
      // session, what the page sent to the proxy and got back, and the chat.
      const seen = await page.evaluate(() => {
        const session = window.platform.agents.sessions()[0];
        return {
          events: JSON.stringify(session?.events()),
          tools: JSON.stringify(session?.tools()),
          chat: document.querySelector('[data-testid="chat"]')?.textContent ?? "",
        };
      });
      const events = JSON.parse(seen.events) as { type: string; tool?: string }[];
      expect(events.map((e) => e.type)).toEqual(
        expect.arrayContaining(["tool-call", "tool-result", "assistant"]),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "tool-result", tool: "system.workbench/get-context" }),
      );
      for (const text of [
        seen.events,
        seen.tools,
        seen.chat,
        JSON.stringify(received.map((r) => r.body)),
        ...traffic.sent,
        ...traffic.answered,
      ])
        expect(text).not.toContain(KEY);
      expect(traffic.sent.length).toBeGreaterThan(0);
    });
  });
});
