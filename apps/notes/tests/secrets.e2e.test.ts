// Seam 2 (statewalker/statewalker-root#265, statewalker/statewalker-platform#103 and #111): fragment
// secrets in apps/notes, on each runtime (tests/runtimes.ts picks them). notes-export declares
// EXPORT_SIGNING_KEY on system.profile's `secrets` point; the user enters it in the settings view,
// the vault keeps it, and the server half gets it as an env binding: its exports come back signed
// with it (HMAC-SHA-256), so the test checks the binding without the key ever leaving the server
// half. Another fragment cannot reach it.
//
// On `browser` the shard pool loads the server half again with its secrets (src/fragment-servers.ts).
// On `node`, `wrangler` and `celld` the page sends them to the launch (`POST
// /_launch/fragments/<id>/secrets`, src/server-secrets.ts), which keeps them in memory and gives
// them to the server half sealed (scripts/sealed-vars.mjs): no file the launch or its runtime
// writes, and nothing it logs, holds the value. Each test opens a new browser context.
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch, type Runtime } from "../scripts/launch.mjs";
import { runtimes } from "./runtimes.js";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const NOTES = "org.statewalker.notes";
const EXPORT = "org.statewalker.notes-export";
const NAME = "EXPORT_SIGNING_KEY";
// Test values, not shaped like any real key (secret scanners flag those). Joined at run time, so
// the test's own source (which vitest caches in a temporary folder) never holds them: the search
// for them on disk finds only what the launch wrote.
const KEY = ["plain", "test", "signing", "key"].join("-");
const OTHER_KEY = ["another", "plain", "test", "key"].join("-");
const PASSWORD = "a long test password";

let browser: Browser;
beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html"))) {
    throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/notes first`);
  }
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

/** Run `body` on the app in a new context, its server halves reachable; fails on any page error. */
async function withPage(
  app: Launched,
  body: (page: Page) => Promise<void>,
  expected: RegExp[] = [],
) {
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
    if (app.mode === "browser")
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

/** Install notes-export from the catalog through the consent screen, until it is active. */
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
    (id) => window.platform.kernel.slots.getSnapshot(window.platform.slots.active).has(id),
    EXPORT,
  );
}

interface Made {
  text: string;
  signature?: string;
  version?: string;
}

/**
 * One export made by notes-export's server half, through the page: its text, and its signature
 * when it has one. While the server half is loaded again (its secrets changed), the host answers
 * that it is not there yet: the export is tried again.
 */
async function exportOnce(page: Page): Promise<Made> {
  const until = Date.now() + 20_000;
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
async function signedExport(page: Page, ms = 20_000) {
  const until = Date.now() + ms;
  for (;;) {
    const made = await exportOnce(page);
    if (made.signature || Date.now() > until) return made;
    await page.waitForTimeout(250);
  }
}

const exportsListed = (page: Page) =>
  page.evaluate(async (id) => {
    const res = await fetch(`fragments/${id}/exports`);
    return ((await res.json()) as { exports: { text: string }[] }).exports.length;
  }, EXPORT);

const hmac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("hex");

/** Every regular file under `dir` whose bytes hold `needle` (FIFOs and sockets skipped). */
function filesHolding(dir: string, needle: string): string[] {
  const found: string[] = [];
  const bytes = Buffer.from(needle);
  const walk = (path: string) => {
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(path);
    } catch {
      return; // gone meanwhile
    }
    if (stats.isDirectory()) {
      for (const entry of readdirSync(path)) walk(join(path, entry));
    } else if (stats.isFile()) {
      try {
        if (readFileSync(path).includes(bytes)) found.push(path);
      } catch {
        // unreadable: not ours
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}

/** What the test process writes to its console and streams, captured until `stop()`. */
function captureLogs() {
  const lines: string[] = [];
  const restore: (() => void)[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const real = console[level];
    console[level] = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
      real.apply(console, args);
    };
    restore.push(() => {
      console[level] = real;
    });
  }
  for (const stream of [process.stdout, process.stderr]) {
    const real = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof stream.write;
    restore.push(() => {
      stream.write = real;
    });
  }
  return {
    text: () => lines.join("\n"),
    stop: () => {
      for (const r of restore) r();
    },
  };
}

/** A POST to the launch's secrets endpoint, outside any page: its status and its body. */
function postSecrets(
  app: Launched,
  id: string,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((done, failed) => {
    const url = new URL(`${app.url}_launch/fragments/${encodeURIComponent(id)}/secrets`);
    const req = httpRequest(
      { host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", failed);
    req.end(body);
  });
}

/** An export made by the launch's server half outside any page. */
async function exportDirect(
  app: Launched,
  headers: Record<string, string> = {},
): Promise<{ status: number; made?: Made }> {
  const res = await fetch(`${app.url}fragments/${EXPORT}/exports`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ notes: [{ text: "direct note" }] }),
  });
  return { status: res.status, made: res.status === 201 ? await res.json() : undefined };
}

/** Exports outside any page until `done(made)` holds, at most 20 s. */
async function exportUntil(app: Launched, done: (made: Made) => boolean): Promise<Made> {
  const until = Date.now() + 20_000;
  for (;;) {
    const last = await exportDirect(app);
    if (last.made && done(last.made)) return last.made;
    if (Date.now() > until) throw new Error(`export: ${last.status} ${JSON.stringify(last.made)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const RUNTIMES = runtimes(["browser", "node", "wrangler", "celld"] as Runtime[]);
if (RUNTIMES.length === 0) it.skip("fragment secrets: no runtime in this run");

for (const mode of RUNTIMES) {
  const server = mode !== "browser";
  describe(`fragment secrets on ${mode}`, () => {
    let app: Launched;
    let data: string;
    let logs: ReturnType<typeof captureLogs>;
    /** The temporary folders that were there before the launch: those it makes are searched. */
    let tmpBefore: Set<string>;
    const newTmp = () =>
      readdirSync(tmpdir())
        .filter((name) => !tmpBefore.has(name))
        .map((name) => join(tmpdir(), name));
    /** The files holding a test key: under the launch's data, and the temporary folders it made. */
    const onDisk = () =>
      [KEY, OTHER_KEY].flatMap((key) => [data, ...newTmp()].flatMap((d) => filesHolding(d, key)));

    beforeAll(async () => {
      tmpBefore = new Set(readdirSync(tmpdir()));
      data = mkdtempSync(join(tmpdir(), "secrets-e2e-"));
      tmpBefore.add(data.slice(tmpdir().length + 1));
      logs = captureLogs();
      app = await launch(mode, server ? { data } : {});
    }, 120_000);
    afterAll(async () => {
      await app?.close();
      logs?.stop();
      // Once the launch has stopped, nothing it or its runtime wrote holds a key, and it never
      // logged one.
      try {
        if (server) {
          expect(onDisk()).toEqual([]);
          expect(logs.text()).not.toContain(KEY);
          expect(logs.text()).not.toContain(OTHER_KEY);
        }
      } finally {
        rmSync(data, { recursive: true, force: true });
      }
    }, 60_000);

    it("a secret entered in settings reaches notes-export's server half as an env binding", async () => {
      await withPage(
        app,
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

          if (server) {
            // Its data was kept over the reload: the export made before the key is still listed.
            await expect(exportsListed(page)).resolves.toBeGreaterThanOrEqual(2);
            // While it runs, no file the launch or its runtime wrote holds the key.
            expect(onDisk()).toEqual([]);
          }

          // Cleared, the key leaves the server half.
          await page.evaluate(
            ([id, name]) => window.platform.secrets.of(id as string).delete(name as string),
            [EXPORT, NAME],
          );
          await expect
            .poll(async () => (await exportOnce(page)).signature, { timeout: 20_000 })
            .toBeUndefined();

          // Set again, then the vault locked: locked, the vault gives no bindings, and the server
          // half is loaded again without the key.
          await page.evaluate(
            ([id, name, key]) =>
              window.platform.secrets.of(id as string).put(name as string, key as string),
            [EXPORT, NAME, OTHER_KEY],
          );
          const again = await signedExport(page);
          expect(again.signature).toBe(hmac(OTHER_KEY, again.text));
          await page.evaluate(() => window.platform.vault.lock());
          await expect
            .poll(async () => (await exportOnce(page)).signature, { timeout: 20_000 })
            .toBeUndefined();
          await page
            .locator(
              `[data-testid="settings-secrets"][data-fragment="${EXPORT}"][data-vault="locked"]`,
            )
            .waitFor();
          await expect(card.getByTestId("settings-secrets-notice").innerText()).resolves.toBe(
            "Unlock the vault to enter secrets.",
          );
          // A server half loaded again (its secrets changed) answers 503 for a moment: the host
          // replaces it by removing it and adding it again, as an upgrade does.
        },
        [/status of 503/],
      );
    }, 120_000);

    if (mode === "browser")
      it("a fragment cannot read or set another fragment's secret", async () => {
        await withPage(app, async (page) => {
          await createVault(page);
          await installExport(page);
          await page.evaluate(
            ([id, name, key]) =>
              window.platform.secrets.of(id as string).put(name as string, key as string),
            [EXPORT, NAME, KEY],
          );
          // The notes fragment declares no secrets: its scope refuses the name, and its server
          // half's bindings hold none of notes-export's.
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

    if (server) {
      it("the secrets endpoint answers this app's pages only, and never echoes a value", async () => {
        const json = { "content-type": "application/json" };
        const body = JSON.stringify({ bindings: { [NAME]: KEY } });
        // Another site, a name rebound to this host, a body another site can send unasked.
        await expect(
          postSecrets(app, EXPORT, body, { ...json, "sec-fetch-site": "cross-site" }),
        ).resolves.toMatchObject({ status: 403 });
        const port = new URL(app.url).port;
        await expect(
          postSecrets(app, EXPORT, body, {
            ...json,
            host: `evil.example:${port}`,
            "sec-fetch-site": "same-origin",
          }),
        ).resolves.toMatchObject({ status: 403 });
        await expect(
          postSecrets(app, EXPORT, body, { "content-type": "text/plain" }),
        ).resolves.toMatchObject({ status: 415 });
        await expect(postSecrets(app, "org.example.none", body, json)).resolves.toMatchObject({
          status: 404,
        });
        await expect(
          postSecrets(app, EXPORT, JSON.stringify({ bindings: { [NAME]: 1 } }), json),
        ).resolves.toMatchObject({ status: 400 });
        // Taken: the answer names the binding, never its value.
        const taken = await postSecrets(app, EXPORT, body, json);
        expect(taken.status).toBe(200);
        expect(taken.body).not.toContain(KEY);
        expect(JSON.parse(taken.body)).toMatchObject({ fragment: EXPORT, names: [NAME] });
        const made = await exportUntil(app, (m) => m.signature !== undefined);
        expect(made.signature).toBe(hmac(KEY, made.text));
        // A key sent from outside is replaced by the launch's: the export is still signed.
        const forged = await exportDirect(app, { "x-launch-key": "AAAA" });
        expect(forged.made?.signature).toBe(hmac(KEY, forged.made?.text ?? ""));
        await postSecrets(app, EXPORT, JSON.stringify({ bindings: {} }), json);
        await exportUntil(app, (m) => m.signature === undefined);
      }, 60_000);

      it("a fragment disabled when its secrets change stays disabled, and signs once enabled", async () => {
        await app.setEnabled?.(EXPORT, false);
        try {
          await app.setSecrets?.(EXPORT, { [NAME]: KEY });
          await expect(exportDirect(app)).resolves.toMatchObject({ status: 503 });
        } finally {
          await app.setEnabled?.(EXPORT, true);
        }
        const made = await exportUntil(app, (m) => m.signature !== undefined);
        expect(made.signature).toBe(hmac(KEY, made.text));
        await app.setSecrets?.(EXPORT, {});
      }, 60_000);
    }

    if (mode === "node")
      it("a fragment that leaves and is installed here again by a Move keeps its secrets", async () => {
        // The page sent the key once; a Move away and back does not make it send again.
        await app.setSecrets?.(EXPORT, { [NAME]: KEY });
        await exportUntil(app, (m) => m.signature !== undefined);
        const step = async (action: string, body: unknown = {}) => {
          const res = await fetch(`${app.url}_launch/fragments/${EXPORT}/${action}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          expect(res.status, `${action}: ${await res.clone().text()}`).toBe(200);
          return res.json();
        };
        await step("disable");
        await step("data/delete");
        const host = (await (await fetch(`${app.url}_launch/host.json`)).json()) as {
          offered: Record<string, string>;
        };
        const version = host.offered[EXPORT];
        await step("install", { version });
        await step("enable");
        const made = await exportUntil(app, () => true);
        expect(made.signature).toBe(hmac(KEY, made.text));
        await app.setSecrets?.(EXPORT, {});
      }, 60_000);

    if (mode === "node")
      it("after an upgrade, new secrets reload the version swapped in", async () => {
        const swap = await fetch(`${app.url}_launch/fragments/${EXPORT}/version`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: "0.2.0" }),
        });
        expect(swap.status).toBe(200);
        await app.setSecrets?.(EXPORT, { [NAME]: KEY });
        const made = await exportUntil(app, (m) => m.signature !== undefined);
        expect(made).toMatchObject({ version: "0.2.0", signature: hmac(KEY, made.text) });
        await app.setSecrets?.(EXPORT, {});
      }, 60_000);
  });
}
