// Which hosts a Move supports (statewalker/statewalker-platform#112): `node` ↔ `node` only
// (tests/move.e2e.test.ts). A Move to or from a `browser`, `wrangler` or `celld` host is refused
// before its first step, the reason naming that host and its launch configuration: nothing is
// installed, disabled or exported anywhere, and the source keeps serving the fragment with its data.
// The `wrangler` and `celld` launches also answer their placement paths with a refusal, for a page
// that skips the check. Which runtimes run: tests/runtimes.ts (each paired with a `node` host).
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";
import { runtimes } from "./runtimes.js";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const NOTES = "org.statewalker.notes";

let browser: Browser;
const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html")))
    throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/notes first`);
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(app: Launched): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(30_000);
  await page.goto(app.url);
  await page.getByTestId("notes-view").waitFor();
  return page;
}

async function addNote(page: Page, text: string) {
  const view = page.getByTestId("notes-view");
  await view.getByRole("textbox").fill(text);
  await view.getByRole("button", { name: "Add note" }).click();
  await view.getByRole("listitem").filter({ hasText: text }).waitFor();
}

const notes = async (page: Page) =>
  (await page.getByTestId("notes-view").getByRole("listitem").allTextContents()).map((t) =>
    t.replace(/Copy$/, ""),
  );

/** `placement.move` in the page: its error's message, or undefined when it succeeded. */
const move = (page: Page, to: string) =>
  page.evaluate(
    async ([id, target]) => {
      try {
        await window.placement.move(id, target as `url:${string}`);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    },
    [NOTES, to] as const,
  );

/** The page's `/_launch/` requests other than the host descriptions: the steps of a Move. */
function watchSteps(page: Page): string[] {
  const steps: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/_launch/fragments/")) steps.push(`${request.method()} ${pathname}`);
  });
  return steps;
}

const origin = (url: string) => new URL(url).origin;
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

for (const mode of runtimes(["wrangler", "celld"] as const)) {
  describe(`a Move to or from ${mode} is refused before any step`, () => {
    let server: Launched;
    let node: Launched;
    let target: Launched;
    beforeAll(async () => {
      server = await launch(mode, { data: temp(`move-${mode}-`) });
      // The page's own node host, and a node host that runs nothing yet and lets the page of the
      // `${mode}` host in.
      node = await launch("node", { data: temp("move-node-") });
      target = await launch("node", {
        data: temp("move-target-"),
        fragments: [],
        allowOrigins: [origin(server.url), origin(node.url)],
      });
    }, 180_000);
    afterAll(async () => {
      await server?.close();
      await node?.close();
      await target?.close();
    });

    it(`describes itself as a host that cannot take part, and refuses each step`, async () => {
      const description = await fetch(new URL("_launch/host.json", server.url));
      expect(description.status).toBe(200);
      expect(await description.json()).toMatchObject({ launch: mode, placement: false });
      const install = await fetch(new URL(`_launch/fragments/${NOTES}/install`, server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "0.1.0" }),
      });
      expect(install.status).toBe(501);
      expect(await install.text()).toMatch(
        new RegExp(`${mode} launch configuration.*cannot take part in a Move: only node hosts do`),
      );
      // A node host says it can.
      const nodeDescription = await (await fetch(new URL("_launch/host.json", node.url))).json();
      expect(nodeDescription).toMatchObject({ launch: "node", placement: true });
    });

    it(`refuses a Move from a node page to ${mode}, naming it`, async () => {
      const page = await open(node);
      const steps = watchSteps(page);
      try {
        await addNote(page, "Stays on node");
        const reason = await move(page, `url:${server.url}`);
        expect(reason).toMatch(
          new RegExp(`${literal(server.url)} \\(${mode}\\) cannot take part in a Move`),
        );
        expect(steps).toEqual([]);
        expect(node.host?.state(NOTES)).toBe("enabled");
        await page.reload();
        await page.getByTestId("notes-view").waitFor();
        await expect(notes(page)).resolves.toEqual(["Stays on node"]);
      } finally {
        await page.close();
      }
    }, 120_000);

    it(`refuses a Move from a ${mode} page to node, naming ${mode}`, async () => {
      const page = await open(server);
      const steps = watchSteps(page);
      try {
        await addNote(page, `Stays on ${mode}`);
        const reason = await move(page, `url:${target.url}`);
        expect(reason).toMatch(
          new RegExp(`${literal(server.url)} \\(${mode}\\) cannot take part in a Move`),
        );
        expect(steps).toEqual([]);
        expect(target.host?.state(NOTES)).toBeUndefined();
        await page.reload();
        await page.getByTestId("notes-view").waitFor();
        await expect(notes(page)).resolves.toContain(`Stays on ${mode}`);
      } finally {
        await page.close();
      }
    }, 120_000);
  });
}

if (runtimes(["browser"]).length > 0) {
  describe("a Move away from a browser host is refused before any step", () => {
    let app: Launched;
    let target: Launched;
    beforeAll(async () => {
      app = await launch("browser");
      target = await launch("node", {
        data: temp("move-target-"),
        fragments: [],
        allowOrigins: [origin(app.url)],
      });
    }, 180_000);
    afterAll(async () => {
      await app?.close();
      await target?.close();
    });

    it("refuses it, naming the browser host, and installs nothing on the node host", async () => {
      const page = await open(app);
      const steps = watchSteps(page);
      try {
        await addNote(page, "Stays in the browser");
        const reason = await move(page, `url:${target.url}`);
        expect(reason).toMatch(
          new RegExp(`${literal(app.url)} \\(browser\\) cannot take part in a Move`),
        );
        expect(steps).toEqual([]);
        expect(target.host?.state(NOTES)).toBeUndefined();
        await expect(notes(page)).resolves.toEqual(["Stays in the browser"]);
      } finally {
        await page.close();
      }
    }, 120_000);
  });
}

if (runtimes(["browser", "wrangler", "celld"]).length === 0)
  it.skip("a Move to or from a host other than node: no runtime in this run");
