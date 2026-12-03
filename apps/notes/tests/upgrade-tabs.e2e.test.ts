// Seam 2 (statewalker/statewalker-platform#131): an upgrade or a rollback of notes-export in one tab
// reaches every other open tab of apps/notes live, on the hosts that run its server half and its
// upgrades (browser and node; which run: tests/runtimes.ts). Two pages of one browser context share
// the profile (localStorage), so the record of the archive a fragment runs (`fragments/<id>`) is
// one: the tab that upgrades writes it and says so on a BroadcastChannel; the others follow it.
//
// Under `browser` the tabs also share the shard pool, which runs the newest-added copy of a server
// half: a tab still on the old version re-adding it (on a secret change) would roll every tab back.
// The test checks it does not.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";
import { runtimes } from "./runtimes.js";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const NOTES = "org.statewalker.notes";
const EXPORT = "org.statewalker.notes-export";
/** How long another tab may take to follow an upgrade. */
const FOLLOW_MS = 15_000;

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

/** Every message of a page and its workers saying a migration did not apply (ran again). */
function watchMigrations(page: Page, seen: string[]) {
  const keep = (text: string) => {
    if (/unsupported/.test(text) && /migrations\[/.test(text)) seen.push(text);
  };
  page.on("console", (m) => keep(m.text()));
  page.on("worker", (worker) => worker.on("console", (m) => keep(m.text())));
}

async function open(context: BrowserContext, app: Launched, seen: string[]): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  watchMigrations(page, seen);
  await page.goto(app.url);
  await page.getByTestId("workbench").waitFor();
  return page;
}

const manager = (page: Page) => page.getByTestId("fragments-view");
const entry = (page: Page) =>
  manager(page).locator(`[data-testid="fragment-entry"][data-fragment="${EXPORT}"]`);
const upgradeDialog = (page: Page) => page.getByTestId("upgrade-dialog");
const activity = (page: Page, name: string) =>
  page.getByTestId("activitybar").getByRole("button", { name, exact: true });

async function showFragments(page: Page) {
  await activity(page, "Fragments").click();
  await manager(page).waitFor();
}

async function installExport(page: Page) {
  await page.evaluate(
    ([id, t]) => window.platform.commands.call(id as string, { text: t }),
    [`${NOTES}/add-note`, "milk"],
  );
  await showFragments(page);
  await manager(page)
    .locator(`[data-testid="fragment-available"][data-fragment="${EXPORT}"]`)
    .getByRole("button", { name: "Install…" })
    .click();
  await page.getByTestId("consent-dialog").getByRole("button", { name: "Install" }).click();
  await page.getByTestId("consent-dialog").waitFor({ state: "detached" });
  await waitActive(page, "0.1.0");
}

/** Waits until notes-export runs `version` in this tab, its client half active. */
async function waitActive(page: Page, version: string, timeout = 30_000) {
  await page.waitForFunction(
    ({ id, v }) =>
      window.platform.kernel.slots.getSnapshot(window.platform.slots.active).get(id)?.manifest
        .version === v,
    { id: EXPORT, v: version },
    { timeout },
  );
}

/** The version notes-export's server half answers this tab with. */
async function servedVersion(page: Page): Promise<string> {
  return page.evaluate(async (id) => {
    const response = await fetch(`fragments/${id}/exports`);
    if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
    return ((await response.json()) as { version: string }).version;
  }, EXPORT);
}

/** Polls the server half from `page` until it answers `version` (a reload answers 503 a moment). */
async function waitServed(page: Page, version: string, ms = FOLLOW_MS) {
  const until = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      last = await servedVersion(page);
      if (last === version) return;
    } catch (error) {
      last = error;
    }
    if (Date.now() > until)
      throw new Error(`the server half did not answer ${version} within ${ms} ms: ${last}`);
    await page.waitForTimeout(250);
  }
}

async function upgrade(page: Page, version: string) {
  await showFragments(page);
  await entry(page).locator(`[data-testid="fragment-upgrade"][data-version="${version}"]`).click();
  const dialog = upgradeDialog(page);
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Upgrade" }).click();
  await dialog.waitFor({ state: "detached" });
  await waitActive(page, version);
}

const recordedMigrations = (page: Page) =>
  page.evaluate(
    (id) => window.platform.profile.get(`migrations/${id}`) as { applied: string[] } | undefined,
    EXPORT,
  );

for (const mode of runtimes(["browser", "node"])) {
  describe(`an upgrade in one tab reaches the others on ${mode}`, () => {
    let app: Launched;
    let data: string | undefined;
    beforeAll(async () => {
      data = mode === "browser" ? undefined : mkdtempSync(join(tmpdir(), `upgrade-tabs-${mode}-`));
      app = await launch(mode, data ? { data } : {});
    }, 180_000);
    afterAll(async () => {
      await app?.close();
      if (data) rmSync(data, { recursive: true, force: true });
    });

    /** A fresh profile with notes-export 0.1.0, open in two tabs. */
    async function twoTabs(seen: string[]) {
      const context = await browser.newContext();
      const a = await open(context, app, seen);
      if (mode !== "browser") await app.removeData?.(EXPORT);
      await installExport(a);
      const b = await open(context, app, seen);
      await waitActive(b, "0.1.0");
      return { context, a, b };
    }

    it("follows an upgrade and a rollback without a reload; a third tab boots at the upgrade", async () => {
      const seen: string[] = [];
      const { context, a, b } = await twoTabs(seen);
      try {
        // Tab B counts its loads: following must not reload it.
        await b.evaluate(() => {
          (window as unknown as { notReloaded: boolean }).notReloaded = true;
        });
        await upgrade(a, "0.2.0");
        await waitActive(b, "0.2.0", FOLLOW_MS);
        await waitServed(b, "0.2.0");
        // B's upgrade UI shows the version and its rollback.
        await showFragments(b);
        await entry(b).getByText(`${EXPORT} 0.2.0`).waitFor();
        await entry(b).getByTestId("fragment-rollback").waitFor();

        // Rolled back in A: B goes back to 0.1.0.
        await showFragments(a);
        await entry(a).getByTestId("fragment-rollback").click();
        await waitActive(a, "0.1.0");
        await waitActive(b, "0.1.0", FOLLOW_MS);
        await waitServed(b, "0.1.0");
        await entry(b).getByTestId("fragment-rollback").waitFor({ state: "detached" });
        expect(
          await b.evaluate(() => (window as unknown as { notReloaded?: boolean }).notReloaded),
        ).toBe(true);

        // Upgraded again, a third tab boots at 0.2.0, as a reload does.
        await upgrade(a, "0.2.0");
        await waitActive(b, "0.2.0", FOLLOW_MS);
        const c = await open(context, app, seen);
        await waitActive(c, "0.2.0");
        await waitServed(c, "0.2.0");
        expect(seen).toEqual([]);
      } finally {
        await context.close();
      }
    }, 180_000);

    it("applies a migrating upgrade's tag once, observed from both tabs", async () => {
      const seen: string[] = [];
      const { context, a, b } = await twoTabs(seen);
      try {
        await upgrade(a, "0.3.0");
        await waitActive(b, "0.3.0", FOLLOW_MS);
        await waitServed(b, "0.3.0");
        await waitServed(a, "0.3.0");
        expect(await recordedMigrations(a)).toEqual({ applied: ["v1", "v2"] });
        expect(await recordedMigrations(b)).toEqual({ applied: ["v1", "v2"] });
        if (mode === "node") expect(app.unsupported?.(EXPORT) ?? []).toEqual([]);
        // B's view: no rollback, the reason shown, as in A.
        await showFragments(b);
        await entry(b).getByTestId("fragment-rollback-refused").waitFor();
        expect(seen).toEqual([]);
      } finally {
        await context.close();
      }
    }, 180_000);

    if (mode === "browser")
      it("never lets a tab push an older archive back to the shared shard pool", async () => {
        const seen: string[] = [];
        const { context, a, b } = await twoTabs(seen);
        try {
          await upgrade(a, "0.2.0");
          await waitServed(a, "0.2.0");
          await waitActive(b, "0.2.0", FOLLOW_MS);
          // A secret change in B loads B's copy of the server half again, newest in the pool.
          await b.evaluate(async (id) => {
            await window.platform.vault.create("a long enough password");
            await window.platform.secrets.of(id).put("EXPORT_SIGNING_KEY", "k-131");
          }, EXPORT);
          await b.waitForFunction(
            (id) => window.fragmentServers?.loadedArchive(id) !== undefined,
            EXPORT,
          );
          // Let B's pass run, then both tabs still reach 0.2.0.
          await b.evaluate(() => window.fragmentServers?.settled());
          await waitServed(b, "0.2.0");
          await waitServed(a, "0.2.0");
          for (let i = 0; i < 4; i++) {
            expect(await servedVersion(a)).toBe("0.2.0");
            await a.waitForTimeout(250);
          }
          expect(seen).toEqual([]);
        } finally {
          await context.close();
        }
      }, 180_000);

    if (mode === "browser")
      it("keeps a tab that has not followed yet from loading its older archive into the pool", async () => {
        const seen: string[] = [];
        const { context, a, b } = await twoTabs(seen);
        try {
          // B stops hearing the other tabs: its kernel stays on 0.1.0 after A upgrades.
          await b.evaluate(() => window.tabSignals?.close());
          await upgrade(a, "0.2.0");
          await waitServed(a, "0.2.0");
          await b.waitForTimeout(1_000);
          await waitActive(b, "0.1.0");
          // A secret change in B would load its 0.1.0 copy, the newest, into the shared pool.
          await b.evaluate(async (id) => {
            await window.platform.vault.create("a long enough password");
            await window.platform.secrets.of(id).put("EXPORT_SIGNING_KEY", "k-131");
          }, EXPORT);
          await b.evaluate(() => window.fragmentServers?.settled());
          for (let i = 0; i < 4; i++) {
            expect(await servedVersion(a)).toBe("0.2.0");
            expect(await servedVersion(b)).toBe("0.2.0");
            await a.waitForTimeout(250);
          }
          expect(seen).toEqual([]);
        } finally {
          await context.close();
        }
      }, 180_000);
  });
}
if (runtimes(["browser", "node"]).length === 0)
  it.skip("an upgrade in one tab reaches the others: no runtime in this run");
