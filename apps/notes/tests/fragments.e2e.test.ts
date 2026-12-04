// Seam 2 (statewalker/statewalker-root#259, the server-half tracer): the notes fragment's server half,
// one fragment DO at `idFromName("org.statewalker.notes")`, reached at
// `/fragments/org.statewalker.notes/…` in each launch configuration (scripts/launch.mjs):
//
//   browser   CellB in the page's origin: a ServiceWorker routing to a pool of shard workers;
//   node      CellB on Node: one fragment host serving every server half;
//   wrangler  `wrangler dev` behind the app's server;
//   celld     `celld dev` behind the app's server.
//
// Which of them run: tests/runtimes.ts (`NOTES_RUNTIMES`, statewalker/statewalker-root#279).
//
// The built app (`pnpm run build`) is served by each; the page saves and reads notes through the
// fragment DO. Unknown fragments answer 404 and disabled ones 503 without waking a DO, and
// `/peers/<self>/fragments/…` answers as `/fragments/…`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";
import { type Runtime, runtimes } from "./runtimes.js";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const NOTES = "org.statewalker.notes";
const PEER = "peer-self";
/** Whether this run tests a runtime (tests/runtimes.ts). */
const runs = (runtime: Runtime) => runtimes([runtime]).length > 0;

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

/** The app opened, its server halves ready (in the browser: the pool following the kernel). */
async function open(app: Launched): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(app.url);
  await page.waitForFunction(() => window.platform !== undefined && window.launch !== undefined);
  if (app.mode === "browser") {
    await page.waitForFunction(() => window.fragmentServers !== undefined);
    await page.evaluate(() => window.fragmentServers?.settled());
  }
  return page;
}

/** A request from the page, as the client half would make it. */
const call = (page: Page, path: string, init?: { method: string; body?: unknown }) =>
  page.evaluate(
    async ([p, i]) => {
      const res = await fetch(p, {
        method: i?.method ?? "GET",
        ...(i?.body !== undefined
          ? { body: JSON.stringify(i.body), headers: { "content-type": "application/json" } }
          : {}),
      });
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, text, json };
    },
    [path, init] as const,
  );

const notesOf = (page: Page) =>
  call(page, `fragments/${NOTES}/notes`).then((r) =>
    (r.json as { notes: { text: string }[] }).notes.map((n) => n.text),
  );

for (const mode of runtimes(["browser", "node", "wrangler", "celld"])) {
  describe(`launch configuration: ${mode}`, () => {
    let app: Launched;
    let data: string | undefined;
    beforeAll(async () => {
      data = mode === "browser" ? undefined : mkdtempSync(join(tmpdir(), `notes-${mode}-`));
      app = await launch(mode, { peerId: PEER, ...(data ? { data } : {}) });
    }, 180_000);
    afterAll(async () => {
      await app?.close();
      if (data) rmSync(data, { recursive: true, force: true });
    });

    it("saves and reads notes through the notes fragment DO", async () => {
      const page = await open(app);
      const stamp = Date.now().toString(36);
      const before = await notesOf(page);
      const saved = await call(page, `fragments/${NOTES}/notes`, {
        method: "POST",
        body: { text: `buy milk ${stamp}` },
      });
      expect(saved.status, saved.text).toBe(201);
      expect(saved.json).toMatchObject({ text: `buy milk ${stamp}`, count: before.length + 1 });
      expect(await notesOf(page)).toEqual([...before, `buy milk ${stamp}`]);
      // A refused note: the DO's own answer.
      expect(
        (await call(page, `fragments/${NOTES}/notes`, { method: "POST", body: {} })).status,
      ).toBe(400);
      // Another page (a reload) reads what the DO kept.
      await page.reload();
      await page.waitForFunction(() => window.platform !== undefined);
      if (mode === "browser") {
        await page.waitForFunction(() => window.fragmentServers !== undefined);
        await page.evaluate(() => window.fragmentServers?.settled());
      }
      expect(await notesOf(page)).toContain(`buy milk ${stamp}`);
      await page.context().close();
    }, 120_000);

    it("answers 404 for a fragment the host does not have, and /peers/<self>/ as /", async () => {
      const page = await open(app);
      expect((await call(page, "fragments/org.example.nope/notes")).status).toBe(404);
      const direct = await notesOf(page);
      const viaPeer = await call(page, `peers/${PEER}/fragments/${NOTES}/notes`);
      expect(viaPeer.status, viaPeer.text).toBe(200);
      expect((viaPeer.json as { notes: { text: string }[] }).notes.map((n) => n.text)).toEqual(
        direct,
      );
      await page.context().close();
    }, 120_000);

    // statewalker/statewalker-root#436: the notes view keeps its notes in its fragment DO.
    it("the notes view adds, lists after a reload, and undoes through the fragment DO", async () => {
      const page = await open(app);
      const view = page.getByTestId("notes-view");
      await view.waitFor();
      const text = `from the view ${Date.now().toString(36)}`;
      await page.keyboard.press("Control+Alt+KeyN");
      const dialog = page.getByRole("dialog", { name: "New note" });
      await dialog.getByRole("textbox", { name: "Note" }).fill(text);
      await page.keyboard.press("Enter");
      await view.getByRole("listitem").filter({ hasText: text }).waitFor();
      // In the DO, not only on the page.
      expect(await notesOf(page)).toContain(text);
      await page.reload();
      await page
        .getByTestId("notes-view")
        .getByRole("listitem")
        .filter({ hasText: text })
        .waitFor();
      // Undo, from a second note's notification: gone from the view and from the DO.
      const undone = `${text} (undone)`;
      await page.keyboard.press("Control+Alt+KeyN");
      await dialog.getByRole("textbox", { name: "Note" }).fill(undone);
      await page.keyboard.press("Enter");
      const toast = page.getByTestId("notification").filter({ hasText: undone });
      await toast.getByRole("button", { name: "Undo" }).click();
      await page
        .getByTestId("notes-view")
        .getByRole("listitem")
        .filter({ hasText: undone })
        .waitFor({
          state: "detached",
        });
      expect(await notesOf(page)).not.toContain(undone);
      expect(await notesOf(page)).toContain(text);
      await page.context().close();
    }, 120_000);

    it("a disabled server half shows as an error in the notes view, and the shell keeps working", async () => {
      const page = await open(app);
      const view = page.getByTestId("notes-view");
      await view.waitFor();
      const setServer = (on: boolean) =>
        mode === "browser"
          ? page.evaluate(
              async ([id, enable]) => {
                // The pool alone, so the kernel keeps the view: only the server half is off.
                if (enable) await window.fragmentServers?.pool.enable(id);
                else await window.fragmentServers?.pool.disable(id);
              },
              [NOTES, on] as const,
            )
          : app.setEnabled?.(NOTES, on);
      await setServer(false);
      try {
        await view.getByRole("textbox", { name: "Note" }).fill("while the server is off");
        await view.getByRole("button", { name: "Add note" }).click();
        await view.getByRole("alert").waitFor();
        const message = await view.getByRole("alert").innerText();
        expect(message).toMatch(/503|disabled/i);
        // The shell still runs commands.
        await expect(
          page.evaluate(() => window.platform.commands.list().length),
        ).resolves.toBeGreaterThan(0);
      } finally {
        await setServer(true);
      }
      await page.context().close();
    }, 120_000);

    // statewalker/statewalker-platform#135: a POST right after the pool's disable resolves answers
    // 503, never a shard's 404, however the ServiceWorker and the shards interleave (cellb 0.21.1).
    it.runIf(mode === "browser")(
      "a POST right after the pool disables the server half answers 503, every time",
      async () => {
        const page = await open(app);
        const before = await notesOf(page);
        const answers = await page.evaluate(async (id) => {
          const seen: string[] = [];
          for (let i = 0; i < 20; i++) {
            await window.fragmentServers?.pool.disable(id);
            const res = await fetch(`fragments/${id}/notes`, {
              method: "POST",
              body: JSON.stringify({ text: `while disabled ${i}` }),
              headers: { "content-type": "application/json" },
            });
            seen.push(`${res.status} ${await res.text()}`);
            await window.fragmentServers?.pool.enable(id);
          }
          return seen;
        }, NOTES);
        expect(answers).toHaveLength(20);
        expect(answers.filter((a) => !a.startsWith("503 "))).toEqual([]);
        // None of them reached the DO.
        expect(await notesOf(page)).toEqual(before);
        await page.context().close();
      },
      180_000,
    );

    it("answers 503 for a disabled fragment without waking its DO; enabled again, it serves", async () => {
      const page = await open(app);
      const before = await notesOf(page);
      if (mode === "browser") {
        // The kernel disables the fragment; the pool follows, and the router answers 503.
        await page.evaluate(async (id) => {
          await window.platform.kernel.disable(id);
          await window.fragmentServers?.settled();
        }, NOTES);
      } else await app.setEnabled?.(NOTES, false);
      for (let i = 0; i < 3; i++) {
        const res = await call(page, `fragments/${NOTES}/notes`, {
          method: "POST",
          body: { text: `while disabled ${i}` },
        });
        expect(res.status, res.text).toBe(503);
      }
      if (mode === "browser") {
        await page.evaluate(async (id) => {
          await window.platform.kernel.enable(id);
          await window.fragmentServers?.settled();
        }, NOTES);
      } else await app.setEnabled?.(NOTES, true);
      // Nothing the 503s carried reached the DO.
      expect(await notesOf(page)).toEqual(before);
      await page.context().close();
    }, 120_000);

    // The merge gate's pass 1 on statewalker/statewalker-kernel#67 (H2): a body sent chunked (or
    // with `Expect: 100-continue`) reaches the DO, through every server.
    it.skipIf(mode === "browser")(
      "takes a chunked request body",
      async () => {
        const url = new URL(`fragments/${NOTES}/notes`, app.url);
        const status = await new Promise<number>((done, fail) => {
          const req = httpRequest(
            url,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "transfer-encoding": "chunked",
                expect: "100-continue",
              },
            },
            (res) => {
              res.resume();
              done(res.statusCode ?? 0);
            },
          );
          req.on("error", fail);
          req.on("continue", () => {
            req.write('{"text":');
            req.end('"chunked"}');
          });
        });
        expect(status).toBe(201);
      },
      60_000,
    );

    // statewalker/statewalker-kernel#76: a POST a page of another origin can send without a
    // preflight (a text, a form, no type) never reaches a DO, whatever the browser sends besides.
    it.skipIf(mode === "browser")(
      "refuses a POST another site could send without a preflight",
      async () => {
        const url = new URL(`fragments/${NOTES}/notes`, app.url);
        const post = (headers: Record<string, string>, body: string) =>
          fetch(url, { method: "POST", headers, body }).then((r) => r.status);
        const note = JSON.stringify({ text: "from elsewhere" });
        await expect(post({ "content-type": "text/plain" }, note)).resolves.toBe(415);
        await expect(post({ "content-type": "text/plain;charset=UTF-8" }, note)).resolves.toBe(415);
        await expect(
          post({ "content-type": "application/x-www-form-urlencoded" }, "text=x"),
        ).resolves.toBe(415);
        await expect(
          post({ "content-type": "multipart/form-data; boundary=b" }, "--b--"),
        ).resolves.toBe(415);
        // No type at all: what a no-cors Blob without one sends.
        const untyped = await new Promise<number>((done, fail) => {
          const req = httpRequest(url, { method: "POST" }, (res) => {
            res.resume();
            done(res.statusCode ?? 0);
          });
          req.on("error", fail);
          req.end(note);
        });
        expect(untyped).toBe(415);
        // The app's own requests (JSON) go on.
        await expect(post({ "content-type": "application/json" }, note)).resolves.toBe(201);
      },
      60_000,
    );

    // statewalker/statewalker-kernel#78: a server half's own `wrangler dev` (or `celld dev`) port,
    // which a page could find, reaches no DO: only what this launch's server forwards does.
    it.skipIf(mode !== "wrangler" && mode !== "celld")(
      "answers on a Worker's own port only what the launch server forwards",
      async () => {
        const bases = app.workerBases?.() ?? new Map<string, string>();
        for (const id of [NOTES, "system.tasks"]) {
          const base = bases.get(id);
          expect(base).toBeDefined();
          const direct = await fetch(
            `${base}/fragments/${id}/${id === NOTES ? "notes" : "queue"}`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: id === NOTES ? JSON.stringify({ text: "around" }) : "{}",
            },
          );
          expect(direct.status).toBe(403);
          await expect(
            fetch(`${base}/fragments/${NOTES}/notes`).then((r) => r.status),
          ).resolves.toBe(403);
        }
        // Through the launch server, as the page sends it, it goes on.
        const through = await fetch(new URL(`fragments/${NOTES}/notes`, app.url));
        expect(through.status).toBe(200);
      },
      60_000,
    );

    // H1: a fragment whose server half cannot load does not stop the pool following the others,
    // and an upgrade loads the upgraded archive's server half.
    it.skipIf(mode !== "browser")(
      "keeps following the kernel past a server half that cannot load, and reloads an upgraded one",
      async () => {
        const page = await open(app);
        const loaded = await page.evaluate(async (id) => {
          const { kernel, slots } = window.platform;
          // A fragment with a server aspect the build has no bundle for.
          await kernel.install([
            {
              "fragment.jsonc": JSON.stringify({
                $schema:
                  "../../node_modules/@statewalker/kernel.core/schemas/fragment.v1.schema.json",
                id: "org.example.broken",
                version: "0.1.0",
                engines: { platform: "^0.1.0" },
                aspects: { server: {} },
              }),
              "wrangler.jsonc": JSON.stringify({
                name: "org-example-broken",
                main: "server/index.js",
                compatibility_date: "2025-06-01",
                durable_objects: { bindings: [{ name: "FRAGMENT", class_name: "F" }] },
              }),
            },
          ]);
          await kernel.enable("org.example.broken");
          await window.fragmentServers?.settled();
          // notes upgraded to a new archive: it now comes after the broken fragment.
          const notes = kernel.slots.getSnapshot(slots.installed).get(id);
          if (!notes) throw new Error("notes is not installed");
          const manifest = JSON.parse(
            (notes.files["fragment.jsonc"] ?? "").replace(/^\s*\/\/.*$/gm, ""),
          );
          const upgraded = await kernel.upgrade(id, {
            ...notes.files,
            "fragment.jsonc": JSON.stringify({ ...manifest, version: "0.1.1" }),
          });
          await window.fragmentServers?.settled();
          return {
            archive: upgraded.archive,
            loaded: window.fragmentServers?.loadedArchive(id),
            broken: window.fragmentServers?.loadedArchive("org.example.broken"),
          };
        }, NOTES);
        expect(loaded.loaded).toBe(loaded.archive);
        expect(loaded.broken).toBeUndefined();
        expect((await call(page, `fragments/${NOTES}/notes`)).status).toBe(200);
        // The broken fragment comes first now: notes still follows the kernel.
        await page.evaluate(async (id) => {
          await window.platform.kernel.disable(id);
          await window.fragmentServers?.settled();
        }, NOTES);
        expect((await call(page, `fragments/${NOTES}/notes`)).status).toBe(503);
        await page.context().close();
      },
      120_000,
    );
  });
}

// Merge gate pass 1 on statewalker/statewalker-kernel#69 (H1): the browser server halves that cannot
// start are an error in the notes view, not a view waiting forever.
describe.skipIf(!runs("browser"))(
  "launch configuration: browser, its server halves unable to start",
  () => {
    let app: Launched;
    beforeAll(async () => {
      app = await launch("browser");
    }, 60_000);
    afterAll(async () => {
      await app?.close();
    });

    it("shows the failure in the notes view", async () => {
      const context = await browser.newContext();
      // No router ServiceWorker: the server halves cannot start.
      await context.route("**/fragments-sw.js", (route) => route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      await page.goto(app.url);
      const view = page.getByTestId("notes-view");
      await view.getByRole("alert").waitFor();
      expect(await view.getByRole("alert").innerText()).toMatch(/server halves did not start/i);
      await view.getByRole("textbox", { name: "Note" }).fill("no server");
      await view.getByRole("button", { name: "Add note" }).click();
      await expect
        .poll(() => view.getByRole("alert").innerText())
        .toMatch(/server halves did not start/i);
      await context.close();
    }, 120_000);
  },
);

// H3: a wrangler launch that fails after starting `wrangler dev` leaves no process behind.
describe.skipIf(!runs("wrangler"))("a wrangler launch that fails", () => {
  it("stops the wrangler dev it started", async () => {
    // The workerd processes on the machine, by pid. Others (an earlier test's, still exiting, or
    // another program's) may come and go: only those this launch starts must not survive it
    // (statewalker/statewalker-platform#91).
    const workerd = () => {
      try {
        return new Set(
          execFileSync("pgrep", ["-f", "workerd"], { encoding: "utf8" })
            .trim()
            .split("\n")
            .filter(Boolean),
        );
      } catch {
        return new Set<string>();
      }
    };
    const before = workerd();
    const started = () => [...workerd()].filter((pid) => !before.has(pid));
    // The app's port is taken: the launch fails once its wrangler dev runs.
    const taken = createHttpServer();
    await new Promise<void>((done) => taken.listen(0, "127.0.0.1", done));
    const port = (taken.address() as { port: number }).port;
    try {
      await expect(launch("wrangler", { port })).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await new Promise((done) => taken.close(done));
    }
    for (let i = 0; i < 100 && started().length > 0; i++)
      await new Promise((r) => setTimeout(r, 100));
    expect(started()).toEqual([]);
  }, 180_000);
});

// statewalker/statewalker-platform#89: a `browser` launch leaves its router ServiceWorker in the
// origin; a later `node` launch on the same port must reach its own server, not that worker.
// Run with node: the configuration whose server it checks.
describe.skipIf(!runs("node"))("a node launch after a browser launch on the same origin", () => {
  it("reaches the node host, not the ServiceWorker the browser launch left", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const first = await launch("browser");
    const port = Number(new URL(first.url).port);
    await page.goto(first.url);
    await page.waitForFunction(() => window.fragmentServers !== undefined);
    await page.evaluate(() => window.fragmentServers?.settled());
    await page.close();
    await first.close();

    const data = mkdtempSync(join(tmpdir(), "notes-node-after-browser-"));
    const second = await launch("node", { port, data });
    try {
      const again = await context.newPage();
      again.setDefaultTimeout(20_000);
      await again.goto(second.url);
      await again.waitForFunction(
        () => window.launch?.fragments === "server" && window.platform !== undefined,
      );
      const saved = await call(again, `fragments/${NOTES}/notes`, {
        method: "POST",
        body: { text: "after a browser launch" },
      });
      expect(saved.status, saved.text).toBe(201);
      expect(await again.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
    } finally {
      await context.close();
      await second.close();
      rmSync(data, { recursive: true, force: true });
    }
  }, 120_000);
});
