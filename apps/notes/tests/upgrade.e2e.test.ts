// Seam 2 (statewalker/statewalker-root#262, its acceptance criteria): notes-export upgraded live in
// apps/notes through system.fragments, on the hosts that run its server half (scripts/launch.mjs:
// browser and node; which run: tests/runtimes.ts). The app's catalog offers four versions of it
// (`fragments/notes-export/upgrades/`):
//
//   0.1.0  the catalog's own: migration v1 creates ExportsFragment
//   0.2.0  no migration: an upgrade that can be rolled back
//   0.3.0  migration v2 renames ExportsFragment to ExportsArchive: the exports kept, no rollback
//   0.4.0  migration v3 deletes ExportsArchive, with its exports, and creates ExportsLedger
//
// An upgrade deactivates notes-export, swaps its archive, runs the migrations its archive brings and
// activates it again. Its server half answers with the version it runs (`version` of
// `GET /exports`), and stamps each export with it.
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

/**
 * Every message of a page and its workers that says a migration did not apply: CellB reports one
 * (`unsupported: migrations[…]`) when a tag runs again on data that has had it.
 */
function watchMigrations(page: Page, seen: string[]) {
  const keep = (text: string) => {
    if (/unsupported/.test(text) && /migrations\[/.test(text)) seen.push(text);
  };
  page.on("console", (m) => keep(m.text()));
  page.on("worker", (worker) => worker.on("console", (m) => keep(m.text())));
}

/** The app in a new tab of `context`, its server halves ready. */
async function open(context: BrowserContext, app: Launched, seen: string[]): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  watchMigrations(page, seen);
  await page.goto(app.url);
  await page.getByTestId("workbench").waitFor();
  return page;
}

async function reload(page: Page) {
  await page.reload();
  await page.getByTestId("workbench").waitFor();
}

const manager = (page: Page) => page.getByTestId("fragments-view");
const entry = (page: Page) =>
  manager(page).locator(`[data-testid="fragment-entry"][data-fragment="${EXPORT}"]`);
const upgradeDialog = (page: Page) => page.getByTestId("upgrade-dialog");
const confirmDialog = (page: Page) => page.getByTestId("fragments-confirm");
const activity = (page: Page, name: string) =>
  page.getByTestId("activitybar").getByRole("button", { name, exact: true });

async function showFragments(page: Page) {
  await activity(page, "Fragments").click();
  await manager(page).waitFor();
}

/** notes-export 0.1.0 from the catalog, through the consent screen, and a few notes. */
async function installExport(page: Page) {
  for (const text of ["milk", "eggs"])
    await page.evaluate(
      ([id, t]) => window.platform.commands.call(id as string, { text: t }),
      [`${NOTES}/add-note`, text],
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

/** Waits until notes-export runs `version`, active, its view's code and its server half both. */
async function waitActive(page: Page, version: string) {
  await page.waitForFunction(
    ({ id, v }) => {
      const f = window.platform.kernel.slots.getSnapshot(window.platform.slots.active).get(id);
      return f?.manifest.version === v;
    },
    { id: EXPORT, v: version },
  );
}

/** What notes-export's server half answers: the version it runs, and the exports it keeps. */
async function served(page: Page) {
  return page.evaluate(async (id) => {
    const response = await fetch(`fragments/${id}/exports`);
    if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
    return (await response.json()) as {
      version: string;
      exports: { id: number; text: string; version?: string }[];
    };
  }, EXPORT);
}

/** One export of the notes, through notes-export's command, as the notes view's action runs it. */
async function exportNotes(page: Page) {
  await page.evaluate((id) => window.platform.commands.call(`${id}/export-notes`, {}), EXPORT);
}

/** The Fragments view's "Upgrade to <version>…", then the upgrade screen. */
async function openUpgrade(page: Page, version: string) {
  await showFragments(page);
  await entry(page).locator(`[data-testid="fragment-upgrade"][data-version="${version}"]`).click();
  await upgradeDialog(page).waitFor();
}

const recordedMigrations = (page: Page) =>
  page.evaluate(
    (id) => window.platform.profile.get(`migrations/${id}`) as { applied: string[] } | undefined,
    EXPORT,
  );

for (const mode of runtimes(["browser", "node"])) {
  describe(`notes-export upgraded live on ${mode}`, () => {
    let app: Launched;
    let data: string | undefined;
    let port: number;
    beforeAll(async () => {
      data = mode === "browser" ? undefined : mkdtempSync(join(tmpdir(), `upgrade-${mode}-`));
      app = await launch(mode, data ? { data } : {});
      port = Number(new URL(app.url).port);
    }, 180_000);
    afterAll(async () => {
      await app?.close();
      if (data) rmSync(data, { recursive: true, force: true });
    });

    /** A new browser context (a fresh profile), notes-export 0.1.0 installed, the host's exports at none. */
    async function fresh(seen: string[]) {
      const context = await browser.newContext();
      const page = await open(context, app, seen);
      // A server host's DO outlives the browser's contexts: each test starts from no exports.
      if (mode !== "browser") await app.removeData?.(EXPORT);
      await installExport(page);
      return { context, page };
    }

    it("upgrades with no migration, keeps it over a reload, and rolls it back", async () => {
      const seen: string[] = [];
      const { context, page } = await fresh(seen);
      try {
        await exportNotes(page);
        expect((await served(page)).version).toBe("0.1.0");
        // The server half's code too comes from the version's archive (the browser's shard pool).
        const bundles: string[] = [];
        page.on("request", (r) => {
          if (r.url().endsWith("/server/bundle.js")) bundles.push(new URL(r.url()).pathname);
        });

        await openUpgrade(page, "0.2.0");
        const dialog = upgradeDialog(page);
        await expect(dialog.getByTestId("consent-from").innerText()).resolves.toBe("0.1.0");
        await expect(dialog.getByTestId("consent-migrations").innerText()).resolves.toBe("none");
        await expect(dialog.getByTestId("consent-rollback").innerText()).resolves.toBe(
          "possible: back to 0.1.0",
        );
        await dialog.getByRole("button", { name: "Upgrade" }).click();
        await dialog.waitFor({ state: "detached" });
        await waitActive(page, "0.2.0");

        if (mode === "browser")
          expect(bundles).toContain(`/archives/${EXPORT}@0.2.0/server/bundle.js`);
        // The new version works with its data: the export made before, and a new one stamped 0.2.0.
        await exportNotes(page);
        const upgraded = await served(page);
        expect(upgraded.version).toBe("0.2.0");
        expect(upgraded.exports.map((e) => e.version)).toEqual(["0.1.0", "0.2.0"]);
        await expect(entry(page).getAttribute("data-state")).resolves.toBe("active");

        // Kept over a reload: the archive upgraded to is in the profile, its rollback too.
        await reload(page);
        await waitActive(page, "0.2.0");
        expect((await served(page)).version).toBe("0.2.0");
        await showFragments(page);
        await entry(page).getByTestId("fragment-rollback").click();
        await waitActive(page, "0.1.0");
        const rolledBack = await served(page);
        expect(rolledBack.version).toBe("0.1.0");
        expect(rolledBack.exports).toHaveLength(2);
        // Nothing left to roll back to.
        await entry(page).getByTestId("fragment-rollback").waitFor({ state: "detached" });
        expect(seen).toEqual([]);
      } finally {
        await context.close();
      }
    }, 120_000);

    it("refuses the rollback once a migration ran, saying why; the migration runs once per tag", async () => {
      const seen: string[] = [];
      const { context, page } = await fresh(seen);
      try {
        await exportNotes(page);
        await openUpgrade(page, "0.3.0");
        const dialog = upgradeDialog(page);
        await expect(dialog.getByTestId("consent-migrations").innerText()).resolves.toBe(
          "v2: renames ExportsFragment to ExportsArchive",
        );
        await expect(dialog.getByTestId("consent-rollback").innerText()).resolves.toBe(
          "not possible once its migrations have run",
        );
        await dialog.getByRole("button", { name: "Upgrade" }).click();
        await dialog.waitFor({ state: "detached" });
        await waitActive(page, "0.3.0");
        // The class renamed, its objects kept: the export made by 0.1.0 is there.
        const upgraded = await served(page);
        expect(upgraded.version).toBe("0.3.0");
        expect(upgraded.exports.map((e) => e.version)).toEqual(["0.1.0"]);

        // No rollback offered, and the reason shown; asked anyway, it is refused with it.
        await expect(entry(page).getByTestId("fragment-rollback").count()).resolves.toBe(0);
        await expect(
          entry(page).getByTestId("fragment-rollback-refused").innerText(),
        ).resolves.toBe(
          "No rollback to 0.1.0: the migrations v2 have run on its data; its data would not fit 0.1.0",
        );
        await expect(
          page.evaluate((id) => window.platform.fragments.rollback(id), EXPORT),
        ).rejects.toThrow(/cannot be rolled back: the migrations v2 have run/);
        expect((await served(page)).version).toBe("0.3.0");
        expect(await recordedMigrations(page)).toEqual({ applied: ["v1", "v2"] });
        if (mode === "node") {
          // A stale page (another device's profile) asking the host for 0.1.0 is refused: its data
          // has had v2, which 0.1.0 lacks. The host keeps running 0.3.0.
          const refused = await page.evaluate(async (id) => {
            const r = await fetch(`_launch/fragments/${id}/version`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ version: "0.1.0" }),
            });
            return { status: r.status, text: await r.text() };
          }, EXPORT);
          expect(refused.status).toBe(409);
          expect(refused.text).toMatch(/v2/);
          expect((await served(page)).version).toBe("0.3.0");
        }

        // Once per tag on this host: a reload starts the server half again on the migrated data
        // (the browser's shards, the node host's project), which runs no tag again.
        await reload(page);
        await waitActive(page, "0.3.0");
        expect((await served(page)).exports).toHaveLength(1);
        if (mode === "node") {
          // The host itself restarts on the same data: it starts the version it ran, migrated.
          await app.close();
          app = await launch(mode, { data, port });
          await reload(page);
          await waitActive(page, "0.3.0");
          const after = await served(page);
          expect(after.version).toBe("0.3.0");
          expect(after.exports).toHaveLength(1);
          expect(app.unsupported?.(EXPORT) ?? []).toEqual([]);
        }
        expect(await recordedMigrations(page)).toEqual({ applied: ["v1", "v2"] });
        expect(seen).toEqual([]);
      } finally {
        await context.close();
      }
    }, 180_000);

    it("stops an upgrade deleting classes at a confirmation; declining keeps the version and its data", async () => {
      const seen: string[] = [];
      const { context, page } = await fresh(seen);
      try {
        await exportNotes(page);
        await openUpgrade(page, "0.3.0");
        await upgradeDialog(page).getByRole("button", { name: "Upgrade" }).click();
        await waitActive(page, "0.3.0");

        await openUpgrade(page, "0.4.0");
        await expect(
          upgradeDialog(page).getByTestId("consent-migrations").innerText(),
        ).resolves.toBe("v3: creates ExportsLedger: deletes ExportsArchive and its data");
        await upgradeDialog(page).getByRole("button", { name: "Upgrade" }).click();
        // The confirmation names the classes; Cancel keeps 0.3.0 and its exports.
        const confirm = confirmDialog(page);
        await expect(confirm.getByRole("heading").innerText()).resolves.toBe(
          "Delete the data of ExportsArchive?",
        );
        await expect(confirm.getByTestId("fragments-confirm-dependents").innerText()).resolves.toBe(
          "ExportsArchive",
        );
        await confirm.getByRole("button", { name: "Cancel" }).click();
        await confirm.waitFor({ state: "detached" });
        await expect(entry(page).getByText(`${EXPORT} 0.3.0`).count()).resolves.toBe(1);
        const kept = await served(page);
        expect(kept.version).toBe("0.3.0");
        expect(kept.exports).toHaveLength(1);

        // Confirmed: 0.4.0 runs, the deleted class's exports gone.
        await openUpgrade(page, "0.4.0");
        await upgradeDialog(page).getByRole("button", { name: "Upgrade" }).click();
        await confirmDialog(page)
          .getByRole("button", { name: "Delete their data and upgrade" })
          .click();
        await waitActive(page, "0.4.0");
        const upgraded = await served(page);
        expect(upgraded.version).toBe("0.4.0");
        expect(upgraded.exports).toEqual([]);
        expect(await recordedMigrations(page)).toEqual({ applied: ["v1", "v2", "v3"] });
        expect(seen).toEqual([]);
      } finally {
        await context.close();
      }
    }, 120_000);
  });
}

// wrangler and celld run one version of each server half (the build's): an upgrade of notes-export
// there is refused by the host, saying why, and nothing changes.
const SINGLE_VERSION = runtimes(["wrangler", "celld"]);
for (const mode of SINGLE_VERSION) {
  describe(`notes-export on ${mode}`, () => {
    let app: Launched;
    let data: string;
    beforeAll(async () => {
      data = mkdtempSync(join(tmpdir(), `upgrade-${mode}-`));
      app = await launch(mode, { data });
    }, 180_000);
    afterAll(async () => {
      await app?.close();
      rmSync(data, { recursive: true, force: true });
    });

    it("is not upgraded: the host refuses, saying why", async () => {
      const seen: string[] = [];
      const context = await browser.newContext();
      try {
        const page = await open(context, app, seen);
        await installExport(page);
        await openUpgrade(page, "0.2.0");
        const dialog = upgradeDialog(page);
        await expect(
          dialog.locator('[data-testid="consent-refusal"][data-code="host-refuses"]').innerText(),
        ).resolves.toBe(
          `this host runs one version of each server half: it cannot run another version of ${EXPORT}`,
        );
        await expect(dialog.getByRole("button", { name: "Upgrade" }).isDisabled()).resolves.toBe(
          true,
        );
        await dialog.getByRole("button", { name: "Decline" }).click();
        expect((await served(page)).version).toBe("0.1.0");
      } finally {
        await context.close();
      }
    }, 120_000);
  });
}
if (runtimes(["browser", "node"]).length === 0 && SINGLE_VERSION.length === 0)
  it.skip("notes-export upgraded live: no runtime in this run");
