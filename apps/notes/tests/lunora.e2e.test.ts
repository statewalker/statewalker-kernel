// Seam 2 (statewalker/statewalker-root#532, step 2): Lunora's todo-app as a fragment
// (fragments/lunora-todos), on CellB in the browser and on Node, and under wrangler and celld (which
// run: tests/runtimes.ts).
// The user installs it from the catalog through the consent screen. Its view renders the todos with
// Lunora's React client against /fragments/org.statewalker.lunora-todos, and a todo added in one
// tab shows in a second tab live, over a WebSocket through the fragment DO to Lunora's ShardDO. A
// command generated from the app's OpenAPI document runs from the palette. Disabled, it answers 503
// without waking a DO; removed, it keeps its data, and "remove with data" deletes it.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { type Launched, launch } from "../scripts/launch.mjs";
import { runtimes } from "./runtimes.js";

const DIST = resolve(import.meta.dirname, "..", "dist");
const TODOS = "org.statewalker.lunora-todos";

let browser: Browser;
beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html"))) {
    throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/notes first`);
  }
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

const manager = (page: Page) => page.getByTestId("fragments-view");
const consent = (page: Page) => page.getByTestId("consent-dialog");
const activity = (page: Page, name: string) =>
  page.getByTestId("activitybar").getByRole("button", { name, exact: true });
const view = (page: Page) => page.getByTestId("todos-view");
const shown = (page: Page) => view(page).getByTestId("todo").allInnerTexts();

/** A page of the app, its errors collected (a fragment without a stylesheet 404s harmlessly). */
async function open(context: BrowserContext, url: string, errors: string[]): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("404")) errors.push(message.text());
  });
  await page.goto(url);
  await page.getByTestId("workbench").waitFor();
  return page;
}

/** lunora-todos from the catalog, through the consent screen, active. */
async function installThroughConsent(page: Page) {
  await activity(page, "Fragments").click();
  await manager(page)
    .locator(`[data-testid="fragment-available"][data-fragment="${TODOS}"]`)
    .getByRole("button", { name: "Install…" })
    .click();
  const dialog = consent(page);
  await dialog.waitFor();
  // The consent screen names what it installs: the fragment and its server half.
  await expect(dialog.innerText()).resolves.toContain("Lunora todos");
  await dialog.getByRole("button", { name: "Install" }).click();
  await dialog.waitFor({ state: "detached" });
  await waitActive(page);
}

const waitActive = (page: Page) =>
  page.waitForFunction(
    (id) => window.platform.kernel.slots.getSnapshot(window.platform.slots.active).has(id),
    TODOS,
  );

/** The Todos view, opened from its activity bar entry, its first list read. */
async function openTodos(page: Page) {
  await activity(page, "Todos").click();
  await view(page).getByTestId("todos-count").waitFor();
}

async function addTodo(page: Page, text: string) {
  await view(page).getByLabel("Todo").fill(text);
  await view(page).getByRole("button", { name: "Add" }).click();
}

/** One Lunora call from the page, straight to the server half (status and body). */
const rpc = (page: Page, functionPath: string, args: Record<string, unknown> = {}) =>
  page.evaluate(
    async ([id, path, a]) => {
      const res = await fetch(`fragments/${id}/_lunora/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ functionPath: path, args: a }),
      });
      return { status: res.status, text: await res.text() };
    },
    [TODOS, functionPath, args] as const,
  );

const listed = async (page: Page) => {
  const res = await rpc(page, "todos:list");
  if (res.status !== 200) throw new Error(`todos:list: ${res.status} ${res.text}`);
  return (JSON.parse(res.text) as { result: { text: string }[] }).result.map((t) => t.text);
};

/** Removed through system.fragments, as its view's Remove buttons do, with or without its data. */
const remove = (page: Page, withData: boolean) =>
  page.evaluate(
    ([id, w]) => window.platform.fragments.remove(id as string, { withData: w as boolean }),
    [TODOS, withData] as const,
  );

/** Installed again without the screens (the consent flow is the first test's). */
async function reinstall(page: Page) {
  await page.evaluate(async (id) => {
    const { fragments } = window.platform;
    const offer = (await fragments.available()).find((a) => a.id === id);
    if (!offer) throw new Error(`${id} is not offered`);
    await fragments.install(await fragments.inspect(offer.files, { source: offer.source }));
  }, TODOS);
  await waitActive(page);
}

/**
 * A WebSocket upgrade from this process: the status it is refused with, or 101 (then closed).
 * `headers` as another site's page would send them, or none.
 */
function upgrade(url: string, headers: Record<string, string> = {}) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => {
      ws.close();
      resolve(101);
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("error", reject);
  });
}
const socketUrl = (app: Launched, id = TODOS) =>
  `${app.url.replace(/^http/, "ws")}fragments/${id}/_lunora/ws`;

// Under wrangler and celld the app's server bridges the upgrade to the server half's dev server
// (statewalker/statewalker-platform#121).
const LUNORA_RUNTIMES = runtimes(["browser", "node", "wrangler", "celld"] as const);
if (LUNORA_RUNTIMES.length === 0) it.skip("lunora-todos: no runtime in this run");
for (const mode of LUNORA_RUNTIMES) {
  describe(`lunora-todos on ${mode}`, () => {
    let app: Launched;
    let data: string;
    let context: BrowserContext;
    let errors: string[];
    let first: Page;
    beforeAll(async () => {
      data = mkdtempSync(join(tmpdir(), `lunora-${mode}-`));
      app = await launch(mode, { data });
      context = await browser.newContext();
      errors = [];
      first = await open(context, app.url, errors);
    }, 180_000);
    afterAll(async () => {
      await context?.close();
      await app?.close();
      rmSync(data, { recursive: true, force: true });
    });

    it("installs from the catalog through the consent screen", async () => {
      await installThroughConsent(first);
      expect(errors).toEqual([]);
    }, 120_000);

    it("renders the todos with Lunora's client; a second tab follows live over a WebSocket", async () => {
      // Both tabs join before either opens its socket: in the browser, a socket open while
      // another tab joins the shard pool stays open but receives nothing more (a CellB gap of the
      // pool, reported on statewalker/statewalker-root#532), so the first tab would miss updates.
      const second = await open(context, app.url, errors);
      try {
        await waitActive(second);
        await openTodos(first);
        await openTodos(second);
        const rpcCalls = () =>
          second.evaluate(
            (id) =>
              performance
                .getEntriesByType("resource")
                .filter((e) => e.name.includes(`fragments/${id}/_lunora/rpc`)).length,
            TODOS,
          );
        const calls = await rpcCalls();
        await addTodo(first, "from the first tab");
        await expect.poll(() => shown(second), { timeout: 15_000 }).toEqual(["from the first tab"]);
        await addTodo(second, "from the second tab");
        await expect
          .poll(() => shown(first), { timeout: 15_000 })
          .toEqual(["from the second tab", "from the first tab"]);
        // The first tab's todo reached the second over its socket: no read, no polling fallback.
        expect(await rpcCalls()).toBe(calls + 1);
      } finally {
        await second.close();
      }
      expect(errors).toEqual([]);
    }, 120_000);

    it("runs a command generated from the app's OpenAPI document from the palette", async () => {
      await openTodos(first);
      await first.keyboard.press("Control+Shift+P");
      const palette = first.getByRole("dialog", { name: "Command Palette" });
      await palette.waitFor();
      const options = await palette.getByRole("option").allInnerTexts();
      // todos:list needs no input; add, toggle and remove do, so the palette leaves them out.
      expect(options).toContain("Lunora query todos:list");
      expect(options.filter((o) => o.startsWith("Lunora mutation"))).toEqual([]);
      await palette.getByRole("combobox").fill("todos:list");
      await first.keyboard.press("Enter");
      await palette.waitFor({ state: "detached" });
      await expect(view(first).getByTestId("last-command").innerText()).resolves.toBe(
        "todos:list: 2 items",
      );
      expect(errors).toEqual([]);
    }, 60_000);

    it("answers 503 while disabled, without waking a DO", async () => {
      const before = await listed(first);
      if (mode === "browser") {
        await first.evaluate(async (id) => {
          await window.platform.kernel.disable(id);
          await window.fragmentServers?.settled();
        }, TODOS);
      } else await app.setEnabled?.(TODOS, false);
      for (let i = 0; i < 3; i++) {
        const res = await rpc(first, "todos:add", { text: `while disabled ${i}` });
        expect(res.status, res.text).toBe(503);
      }
      // A socket too (the server hosts: in the browser the ServiceWorker takes it).
      if (mode !== "browser") expect(await upgrade(socketUrl(app))).toBe(503);
      if (mode === "browser") {
        await first.evaluate(async (id) => {
          await window.platform.kernel.enable(id);
          await window.fragmentServers?.settled();
        }, TODOS);
        await waitActive(first);
      } else await app.setEnabled?.(TODOS, true);
      // Nothing the 503s carried reached the DO.
      expect(await listed(first)).toEqual(before);
    }, 120_000);

    it.skipIf(mode === "browser")(
      "refuses an upgrade from another site (403) and to a fragment it does not hold (404); a Worker's own port refuses one without the launch's secret",
      async () => {
        const url = socketUrl(app);
        expect(
          await upgrade(url, { origin: "http://evil.example", "sec-fetch-site": "cross-site" }),
        ).toBe(403);
        expect(await upgrade(url, { origin: "http://evil.example" })).toBe(403);
        expect(await upgrade(socketUrl(app, "org.example.nope"))).toBe(404);
        const worker = app.workerBases?.().get(TODOS);
        if (mode === "wrangler" || mode === "celld") {
          expect(worker).toBeDefined();
          expect(
            await upgrade(`${worker?.replace(/^http/, "ws")}/fragments/${TODOS}/_lunora/ws`),
          ).toBe(403);
        }
      },
      60_000,
    );

    it("keeps its data over a removal, and deletes it with 'remove with data'", async () => {
      expect(await listed(first)).toHaveLength(2);
      await remove(first, false);
      await reinstall(first);
      expect(await listed(first)).toHaveLength(2);
      await remove(first, true);
      await reinstall(first);
      expect(await listed(first)).toEqual([]);
    }, 120_000);
  });
}
