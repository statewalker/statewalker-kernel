// Seam 2 (statewalker/statewalker-root#265, its acceptance criteria): fragment secrets in apps/notes,
// in the launch configuration `browser` (server halves on CellB in the page's origin). notes-export
// declares EXPORT_SIGNING_KEY on system.profile's `secrets` point; the user enters it in the
// settings view, the vault keeps it, and the server half gets it as an env binding: its exports
// come back signed with it (HMAC-SHA-256), so the test checks the binding without the key ever
// leaving the server half. Another fragment cannot reach it. Each test opens a new browser context.
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";

const DIST = resolve(import.meta.dirname, "..", "dist");
const NOTES = "org.statewalker.notes";
const EXPORT = "org.statewalker.notes-export";
const NAME = "EXPORT_SIGNING_KEY";
// A test value, not shaped like any real key (secret scanners flag those).
const KEY = "plain-test-signing-key";
const PASSWORD = "a long test password";

let browser: Browser;
let app: Launched;
beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html"))) {
    throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/notes first`);
  }
  browser = await chromium.launch();
  app = await launch("browser");
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await app?.close();
});

/** Run `body` on the app in a new context, its server halves started; fails on any page error. */
async function withPage(body: (page: Page) => Promise<void>, expected: RegExp[] = []) {
  const context = await browser.newContext({ locale: "en-US" });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const text = message.text();
    if (message.type() === "error" && !text.includes("404") && !expected.some((e) => e.test(text)))
      errors.push(text);
  });
  try {
    await page.goto(app.url);
    await page.getByTestId("workbench").waitFor();
    await page.waitForFunction(() => window.fragmentServers !== undefined);
    await body(page);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

const activity = (page: Page, name: string) =>
  page.getByTestId("activitybar").getByRole("button", { name, exact: true });
const secretsCard = (page: Page, id: string) =>
  page.locator(`[data-testid="settings-secrets"][data-fragment="${id}"]`);

async function createVault(page: Page) {
  await activity(page, "Vault").click();
  const view = page.getByTestId("vault-view");
  await page.locator('[data-testid="vault-view"][data-status="absent"]').waitFor();
  await view.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await view.getByLabel("Password again").fill(PASSWORD);
  await view.getByRole("button", { name: "Create the vault" }).click();
  await page.locator('[data-testid="vault-view"][data-status="unlocked"]').waitFor();
}

/** Install notes-export from the catalog through the consent screen. */
async function installExport(page: Page) {
  await activity(page, "Fragments").click();
  await page
    .getByTestId("fragments-view")
    .locator(`[data-testid="fragment-available"][data-fragment="${EXPORT}"]`)
    .getByRole("button", { name: "Install…" })
    .click();
  const consent = page.getByTestId("consent-dialog");
  await consent.getByRole("button", { name: "Install" }).click();
  await consent.waitFor({ state: "detached" });
  await page.waitForFunction(
    (id) => window.fragmentServers?.loadedArchive(id) !== undefined,
    EXPORT,
  );
}

/**
 * One export made by notes-export's server half: its text, and its signature when it has one.
 * While the server half is loaded again (its secrets changed), CellB answers that the fragment is
 * not there yet: the export is tried again.
 */
async function exportOnce(page: Page): Promise<{ text: string; signature?: string }> {
  const until = Date.now() + 15_000;
  for (;;) {
    const answer = await page.evaluate(async (id) => {
      const response = await fetch(`fragments/${id}/exports`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notes: [{ text: "signed note" }] }),
      });
      return { status: response.status, body: await response.text() };
    }, EXPORT);
    if (answer.status === 201) return JSON.parse(answer.body);
    if (Date.now() > until) throw new Error(`export: ${answer.status} ${answer.body}`);
    await page.waitForTimeout(250);
  }
}

/** Exports until one is signed (the server half reloads with its secrets), at most `ms`. */
async function signedExport(page: Page, ms = 15_000) {
  const until = Date.now() + ms;
  for (;;) {
    const made = await exportOnce(page);
    if (made.signature || Date.now() > until) return made;
    await page.waitForTimeout(250);
  }
}

const hmac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("hex");

describe("fragment secrets", () => {
  it("a secret entered in settings reaches notes-export's server half as an env binding", async () => {
    await withPage(
      async (page) => {
        await createVault(page);
        await installExport(page);
        // Without the key, the server half signs nothing.
        expect((await exportOnce(page)).signature).toBeUndefined();

        await activity(page, "Settings").click();
        const card = secretsCard(page, EXPORT);
        await card.waitFor();
        const row = card.locator(`[data-secret="${NAME}"]`);
        await expect(row.getByTestId("secret-status").innerText()).resolves.toBe("Not set");
        await card.getByLabel("Export signing key").fill(KEY);
        await card.getByRole("button", { name: "Save" }).click();
        await card.locator(`[data-secret="${NAME}"][data-set="true"]`).waitFor();
        // The field is emptied: the value is never shown again.
        await expect(card.getByLabel("Export signing key").inputValue()).resolves.toBe("");

        // The server half now signs with the key the user entered.
        const made = await signedExport(page);
        expect(made.signature).toBe(hmac(KEY, made.text));

        // Nothing in localStorage holds the key in clear (the vault seals it).
        const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
        expect(stored).not.toContain(KEY);

        // Locked, the vault gives no bindings: the server half is reloaded without the key.
        await page.evaluate(() => window.platform.vault.lock());
        await expect
          .poll(async () => (await exportOnce(page)).signature, { timeout: 15_000 })
          .toBeUndefined();
        await page
          .locator(
            `[data-testid="settings-secrets"][data-fragment="${EXPORT}"][data-vault="locked"]`,
          )
          .waitFor();
        await expect(card.getByTestId("settings-secrets-notice").innerText()).resolves.toBe(
          "Unlock the vault to enter secrets.",
        );
        // A server half loaded again (its secrets changed) answers 503 for a moment: CellB's pool
        // replaces a project by removing it and adding it again, as an upgrade does.
      },
      [/status of 503/],
    );
  });

  it("a fragment cannot read or set another fragment's secret", async () => {
    await withPage(async (page) => {
      await createVault(page);
      await installExport(page);
      await page.evaluate(
        ([id, name, key]) =>
          window.platform.secrets.of(id as string).put(name as string, key as string),
        [EXPORT, NAME, KEY],
      );
      // The notes fragment declares no secrets: its scope refuses the name, and its server half's
      // bindings hold none of notes-export's.
      await expect(
        page.evaluate(
          ([id, name]) =>
            window.platform.secrets
              .of(id as string)
              .put(name as string, "x")
              .then(
                () => "stored",
                (e: Error) => e.name,
              ),
          [NOTES, NAME],
        ),
      ).resolves.toBe("SecretsError");
      await expect(
        page.evaluate((id) => window.platform.secrets.bindings(id), NOTES),
      ).resolves.toEqual({});
      await expect(
        page.evaluate((id) => window.platform.secrets.bindings(id), EXPORT),
      ).resolves.toEqual({ [NAME]: KEY });
      // The settings view lists notes-export's secret only under notes-export.
      await activity(page, "Settings").click();
      await secretsCard(page, EXPORT).waitFor();
      await expect(secretsCard(page, NOTES).count()).resolves.toBe(0);
    });
  });
});
