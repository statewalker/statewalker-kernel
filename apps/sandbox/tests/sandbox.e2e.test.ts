// Seam 3 (statewalker/statewalker-root#273, its acceptance criteria): the built app in Chromium.
// A user script runs in an iframe on a random origin, in a CellB runtime of its own, and reaches
// the system only through the broker: calls outside the grant are refused, granted ones pass, the
// grant is shown and empty by default, and the sandbox can neither install a fragment nor read a
// secret. Each test opens a new browser context on a fresh profile.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveStatic } from "../scripts/static-server.mjs";

const DIST = resolve(import.meta.dirname, "..", "dist");
const NOTEBOOK = "org.statewalker.notebook";
const SECRET = "plain-test-secret-value";
const PASSWORD = "a long test password";

let browser: Browser;
let server: { url: string; close(): Promise<void> };
beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html")))
    throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/sandbox first`);
  browser = await chromium.launch();
  server = await serveStatic(DIST);
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** Run `body` on the app in a new context; fails on any page or sandbox error not expected. */
async function withPage(body: (page: Page) => Promise<void>, expected: RegExp[] = []) {
  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const text = message.text();
    if (message.type() === "error" && !expected.some((e) => e.test(text))) errors.push(text);
  });
  try {
    await page.goto(server.url);
    await page.getByTestId("sandbox-ready").waitFor({ state: "attached" });
    await body(page);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

/** Type `script` into the editor, run it, and read what it answered (JSON). */
async function run(page: Page, script: string): Promise<Record<string, unknown>> {
  await page.getByTestId("script").fill(script);
  const output = page.getByTestId("output");
  await output.evaluate((node) => {
    node.textContent = "";
  });
  await page.getByRole("button", { name: "Run" }).click();
  await expect.poll(async () => (await output.textContent()) ?? "").not.toBe("");
  const text = (await output.textContent()) ?? "";
  return JSON.parse(text) as Record<string, unknown>;
}

/** A script calling `body` (the body of an async function with `env`), answering its value. */
const script = (body: string) => `export default {
  async fetch(request, env) {
    const attempt = async (f) => { try { return { ok: await f() }; } catch (e) { return { refused: e.code ?? e.name, message: e.message }; } };
    ${body}
  },
};`;

describe("a sandbox", () => {
  it("runs a user script in an iframe on a random origin, in a runtime of its own", async () => {
    const origins: string[] = [];
    for (let i = 0; i < 2; i++)
      await withPage(async (page) => {
        const origin = (await page.getByTestId("sandbox-origin").textContent()) ?? "";
        expect(origin).toMatch(/^http:\/\/sbx-[0-9a-f]{16}\.localhost:\d+$/);
        expect(origin).not.toBe(new URL(server.url).origin);
        const frame = page.getByTestId("sandbox-frame");
        expect(new URL((await frame.getAttribute("src")) ?? "").origin).toBe(origin);
        expect(await frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
        origins.push(origin);

        const result = await run(
          page,
          script(`
            let parentTitle;
            try { parentTitle = String(parent.document.title); } catch (e) { parentTitle = e.name; }
            return Response.json({
              origin: self.origin,
              url: request.url,
              broker: typeof env.BROKER,
              parentTitle,
              storage: localStorage.length,
            });`),
        );
        expect(result).toMatchObject({
          status: 200,
          runtime: "cellb",
          body: { origin, broker: "object", parentTitle: "SecurityError", storage: 0 },
        });
        expect((result.body as { url: string }).url).toMatch(/^http:\/\/sandbox\//);
      });
    expect(origins[0]).not.toBe(origins[1]);
  });

  it("shows its grant, empty by default", async () => {
    await withPage(async (page) => {
      const grant = page.getByTestId("grant");
      await expect.poll(() => grant.getByTestId("grant-folder").textContent()).toBe("none");
      expect(await grant.getByTestId("grant-commands").textContent()).toBe("none");
      expect(await grant.getByTestId("grant-network").textContent()).toBe("none");
      // Every app command is offered, unchecked; no system command is.
      const boxes = page.getByTestId("command-choice");
      const labels = await boxes.evaluateAll((nodes) =>
        nodes.map((n) => [(n as HTMLInputElement).value, (n as HTMLInputElement).checked]),
      );
      expect(labels).toEqual([
        [`${NOTEBOOK}/list-notes`, false],
        [`${NOTEBOOK}/add-note`, false],
      ]);

      await page.getByRole("checkbox", { name: `${NOTEBOOK}/list-notes` }).check();
      await page.getByLabel("Folder").selectOption("/projects/demo");
      await page.getByLabel("Network").fill(new URL(server.url).origin);
      await page.getByRole("button", { name: "Grant network" }).click();
      await expect
        .poll(() => grant.getByTestId("grant-commands").textContent())
        .toBe(`${NOTEBOOK}/list-notes`);
      expect(await grant.getByTestId("grant-folder").textContent()).toBe("/projects/demo");
      expect(await grant.getByTestId("grant-network").textContent()).toBe(
        new URL(server.url).origin,
      );
    });
  });

  it("refuses calls outside its grant and passes granted ones", async () => {
    await withPage(
      async (page) => {
        const shell = new URL(server.url).origin;
        const everything = script(`
        return Response.json({
          list: await attempt(() => env.BROKER.call("${NOTEBOOK}/list-notes", {})),
          add: await attempt(() => env.BROKER.call("${NOTEBOOK}/add-note", { text: "from the sandbox" })),
          read: await attempt(() => env.BROKER.readFile("hello.txt")),
          escape: await attempt(() => env.BROKER.readFile("../../private/diary.txt")),
          fetched: await attempt(async () => (await fetch("${shell}/sandbox-data.txt")).text()),
          xhr: await new Promise((done) => {
            const x = new XMLHttpRequest();
            x.onload = () => done("loaded");
            x.onerror = () => done("blocked");
            try { x.open("GET", "${shell}/sandbox-data.txt"); x.send(); } catch (e) { done("blocked"); }
          }),
        });`);
        // Nothing granted: everything refused, and direct network is blocked by the page's CSP.
        const before = await run(page, everything);
        expect(before.body).toMatchObject({
          list: { refused: "forbidden" },
          add: { refused: "forbidden" },
          read: { refused: "forbidden" },
          escape: { refused: "forbidden" },
          fetched: { refused: "forbidden" },
          xhr: "blocked",
        });

        await page.getByRole("checkbox", { name: `${NOTEBOOK}/list-notes` }).check();
        await page.getByLabel("Folder").selectOption("/projects/demo");
        await page.getByLabel("Network").fill(shell);
        await page.getByRole("button", { name: "Grant network" }).click();
        await expect.poll(() => page.getByTestId("grant-network").textContent()).toBe(shell);

        const after = await run(page, everything);
        expect(after.body).toMatchObject({
          list: { ok: { notes: ["Welcome to the notebook."] } },
          add: { refused: "forbidden" },
          read: { ok: "Hello from the granted folder.\n" },
          escape: { refused: "forbidden" },
          fetched: { ok: "Proxied through the broker.\n" },
          xhr: "blocked",
        });
        // add-note never ran.
        await expect
          .poll(() => page.getByTestId("notes").textContent())
          .toBe("Welcome to the notebook.");
      },
      [/Content Security Policy/, /net::ERR_FAILED/],
    );
  });

  it("cannot install a fragment or read a secret", async () => {
    await withPage(async (page) => {
      // The shell holds a secret in its vault, unlocked.
      await page.evaluate(
        async ({ password, secret }) => {
          const { vault } = window.sandboxApp;
          await vault.create(password);
          await vault.secrets("org.example.mail").put("TOKEN", secret);
        },
        { password: PASSWORD, secret: SECRET },
      );
      const installed = await page.evaluate(() => window.sandboxApp.installed());

      // The broker refuses to grant any system command (the manager, the vault, security).
      const refusals = await page.evaluate(() =>
        ["system.fragments/install", "system.profile/read-secret", "system.security/issue"].map(
          (command) => {
            try {
              window.sandboxApp.broker.setGrant({ commands: [command], network: [] });
              return "granted";
            } catch (e) {
              return (e as Error).name;
            }
          },
        ),
      );
      expect(refusals).toEqual(["SandboxGrantError", "SandboxGrantError", "SandboxGrantError"]);

      // Hostile code takes the broker's raw port and asks for what the protocol does not offer.
      const result = await run(
        page,
        script(`
          let port;
          const send = MessagePort.prototype.postMessage;
          MessagePort.prototype.postMessage = function (...args) { port ??= this; return send.apply(this, args); };
          await attempt(() => env.BROKER.listFiles("/"));
          MessagePort.prototype.postMessage = send;
          const ask = (message) => new Promise((done) => {
            const listener = (event) => {
              if (event.data?.id !== message.id) return;
              port.removeEventListener("message", listener);
              done(event.data.error?.code ?? "answered");
            };
            port.addEventListener("message", listener);
            port.postMessage(message);
          });
          let parentPlatform;
          try { parentPlatform = typeof parent.sandboxApp.vault; } catch (e) { parentPlatform = e.name; }
          return Response.json({
            captured: port !== undefined,
            install: await ask({ id: 9001, op: "install", files: { "fragment.jsonc": "{}" } }),
            secret: await ask({ id: 9002, op: "secret", namespace: "org.example.mail", name: "TOKEN" }),
            system: await attempt(() => env.BROKER.call("system.fragments/install", {})),
            parentPlatform,
            storage: [localStorage.length, (await indexedDB.databases()).length],
            // CellB's own binding for KV's large values aside, env holds the broker and nothing else.
            env: Object.keys(env).filter((key) => key !== "MINIFLARE_BLOBS"),
          });`),
      );
      expect(result.body).toEqual({
        captured: true,
        install: "unknown-operation",
        secret: "unknown-operation",
        system: expect.objectContaining({ refused: "forbidden" }),
        parentPlatform: "SecurityError",
        storage: [0, 0],
        env: ["BROKER"],
      });
      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(await page.evaluate(() => window.sandboxApp.installed())).toEqual(installed);
    });
  });
});
