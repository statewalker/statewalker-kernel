// A guided tour of apps/notes: it starts the built app on a fresh `node` host (server halves on
// CellB Node, data in memory), drives Chromium through the platform's features and saves one
// screenshot per state. For demos and reviews of the fragment platform (spec
// statewalker/statewalker-root#215); `tests/tour.e2e.test.ts` runs it so it keeps working.
//
//   node scripts/tour.mjs [--out <dir>] [--scale <1|2>]
//
// Build first (`pnpm run build`). Screenshots go to `tour/` by default (gitignored).
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { launch } from "./launch.mjs";

const NOTES = "org.statewalker.notes";
const EXPORT = "org.statewalker.notes-export";
const SURFACES_VIEW = "org.statewalker.surfaces/surfaces";

/**
 * The states the tour captures, in order: the screenshot's name and what it shows.
 * @type {{ name: string; title: string }[]}
 */
export const STATES = [
  {
    name: "01-fresh-boot",
    title: "A fresh profile: the baseline fragments and the default layout",
  },
  { name: "02-notes-and-menubar", title: "Notes added through a command; the Notes menu" },
  { name: "03-new-note-dialog", title: "Ctrl+Alt+N opens the dialog notes declares" },
  { name: "04-notification-undo", title: "The notification with its Undo" },
  { name: "05-command-palette", title: "The command palette" },
  { name: "06-context-menu", title: "The notes view's context menu" },
  { name: "07-fragments-manager", title: "system.fragments: installed and available fragments" },
  { name: "08-consent-screen", title: "The consent screen of notes-export" },
  { name: "09-notes-export-installed", title: "notes-export active, without a reload" },
  {
    name: "10-export-action-extension",
    title: "notes-export's action on notes' own extension point",
  },
  { name: "11-export-task-running", title: "export-slowly running as a task, its job log" },
  { name: "12-export-task-done", title: "The task's reply; the exports kept in the DO" },
  { name: "13-settings-alphabetical", title: "system.settings: notes sorted alphabetically" },
  { name: "14-french", title: "The interface switched to French" },
  { name: "15-a2ui-surface", title: "An A2UI surface with the NoteEditor component" },
  { name: "16-a2ui-agent-update", title: "The surface updated as an agent would" },
  { name: "17-a2ui-popped-out", title: "The surface popped out into the dock" },
  { name: "18-vault", title: "system.profile's vault" },
  { name: "19-dark-mode", title: "The brand in dark" },
  { name: "20-notes-export-disabled", title: "notes-export disabled: its contributions leave" },
  { name: "21-phone-mode", title: "Phone mode (390 px)" },
  { name: "22-tablet-mode", title: "Tablet mode (820 px)" },
];

/**
 * Run the tour and save `<out>/<name>.png` for each of {@link STATES}.
 * @param {{ out: string; scale?: number; log?: (line: string) => void }} options
 * @returns {Promise<{ files: string[]; errors: string[] }>} the screenshots and the page errors seen
 */
export async function tour({ out, scale = 1, log = () => {} }) {
  mkdirSync(out, { recursive: true });
  const app = await launch("node");
  const browser = await chromium.launch();
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const errors = [];
  try {
    /** @param {import("playwright").Page} page */
    const watch = (page) => {
      page.setDefaultTimeout(15_000);
      page.on("pageerror", (error) => errors.push(error.message));
    };
    const context = await browser.newContext({
      viewport: { width: 1400, height: 860 },
      deviceScaleFactor: scale,
    });
    const page = await context.newPage();
    watch(page);
    let next = 0;
    /** @param {import("playwright").Page} [p] */
    const shot = async (p = page) => {
      const { name, title } = STATES[next++];
      const file = resolve(out, `${name}.png`);
      await p.screenshot({ path: file });
      files.push(file);
      log(`${name}: ${title}`);
    };
    /** @param {string} name */
    const activity = (name) =>
      page.getByTestId("activitybar").getByRole("button", { name, exact: true });
    const settle = (ms = 500) => page.waitForTimeout(ms);
    const addNote = page.getByRole("button", { name: "Add note" });
    const open = async () => {
      await page.getByTestId("workbench").waitFor();
      await addNote.waitFor();
      await settle(800);
    };

    // The chrome around a client-only fragment.
    await page.goto(app.url);
    await open();
    await shot();

    for (const text of ["Buy oat milk", "Call the plumber", "Draft the platform demo"]) {
      await page.getByRole("textbox", { name: "Note" }).first().fill(text);
      await addNote.click();
      await page.getByText(text).waitFor();
    }
    await page.getByRole("menubar").getByRole("menuitem", { name: "Notes" }).click();
    await settle(400);
    await shot();
    await page.keyboard.press("Escape");

    await page.keyboard.press("Control+Alt+N");
    const dialog = page.getByRole("dialog", { name: "New note" });
    await dialog.getByRole("textbox", { name: "Note" }).fill("Water the plants");
    await settle(300);
    await shot();
    await page.keyboard.press("Enter");
    const toast = page.getByText("Note added").first();
    await toast.waitFor();
    await settle(300);
    await shot();

    // A reload drops the notification; the notes stay in their fragment DO.
    await page.reload();
    await open();
    await page.keyboard.press("Control+Shift+P");
    await settle();
    await shot();
    await page.keyboard.press("Escape");

    await page.getByText("Notes: ").first().click({ button: "right" });
    await settle(400);
    await shot();
    await page.keyboard.press("Escape");

    // A fragment installed live, with the user's consent.
    await activity("Fragments").click();
    await settle(800);
    await shot();
    await page
      .locator(`[data-testid="fragment-available"][data-fragment="${EXPORT}"]`)
      .getByRole("button", { name: "Install…" })
      .click();
    const consent = page.getByTestId("consent-dialog");
    await consent.waitFor();
    await settle(400);
    await shot();
    await consent.getByRole("button", { name: "Install" }).click();
    await consent.waitFor({ state: "detached" });
    await activity("Exports").waitFor();
    await settle(1000);
    await shot();

    await activity("Notes").click();
    await page.getByRole("button", { name: "Export", exact: true }).click();
    await page
      .getByText(/Exported \d+ notes/)
      .first()
      .waitFor();
    await settle();
    await shot();

    await activity("Exports").click();
    await page.getByTestId("exports-view").waitFor();
    await page.getByRole("button", { name: "Export as a task" }).click();
    await page.getByTestId("export-run-log").locator("li").nth(1).waitFor();
    await settle(300);
    await shot();
    await page.getByTestId("export-run-reply").waitFor({ timeout: 30_000 });
    await settle(400);
    await shot();

    // Settings and the interface language.
    await activity("Settings").click();
    const notesSettings = page.locator(`[data-testid="settings-page"][data-fragment="${NOTES}"]`);
    await notesSettings.getByLabel("Sort notes by").click();
    await page.getByRole("option", { name: "Alphabetical" }).click();
    await settle();
    await shot();

    await page.getByLabel("Language").selectOption("fr");
    await page.getByText("Bloc-notes").first().waitFor();
    await settle();
    await shot();
    await page.getByLabel("Langue").selectOption("en");
    await page.getByLabel("Language").waitFor();

    // A2UI: a surface, an agent's update, the dock.
    await page.evaluate((id) => window.platform.workbench.open(id), SURFACES_VIEW);
    const inline = page.locator('[data-surface-view][data-where="inline"]');
    await inline.locator(".cm-content").waitFor();
    await settle();
    await shot();
    const agentErrors = await page.evaluate(async () => {
      const el = document.querySelector('[data-surface-view][data-where="inline"]');
      const id = /** @type {string} */ (el?.getAttribute("data-surface-view"));
      const text = window.platform.a2ui.surface(id)?.dataModel.get("/doc/text");
      const { errors } = await window.platform.a2ui.process(
        {
          version: "1.0",
          updateDataModel: {
            surfaceId: id,
            path: "/doc/text",
            value: `${text}\n- Rome: (added by the agent)`,
          },
        },
        { origin: "agent" },
      );
      return errors;
    });
    if (agentErrors.length) throw new Error(`the agent's update: ${JSON.stringify(agentErrors)}`);
    await inline.getByText("added by the agent").waitFor();
    await settle(300);
    await shot();
    await page.getByRole("button", { name: "Pop out" }).click();
    await page.locator('[data-surface-view][data-where="dock"]').waitFor();
    await settle();
    await shot();

    // The vault, the brand in dark, removal repair.
    await activity("Vault").click();
    await page.getByTestId("vault-view").waitFor();
    await settle();
    await shot();

    await page.evaluate(() => window.platform.appearance.setMode("dark"));
    await activity("Notes").click();
    await settle();
    await shot();
    await page.evaluate(() => window.platform.appearance.setMode("light"));

    await page.evaluate((id) => window.platform.kernel.disable(id), EXPORT);
    await activity("Exports").waitFor({ state: "detached" });
    await settle();
    await shot();
    await context.close();

    // The device modes, each in a fresh window (the notes are in the host's DO).
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 820, height: 1100 },
    ]) {
      const device = await browser.newContext({
        viewport,
        deviceScaleFactor: scale,
        hasTouch: true,
      });
      const p = await device.newPage();
      watch(p);
      await p.goto(app.url);
      await p.getByTestId("workbench").waitFor();
      await p.getByRole("button", { name: "Add note" }).waitFor();
      await p.evaluate((id) => window.platform.workbench.open(id), SURFACES_VIEW);
      await p.waitForTimeout(1200);
      await shot(p);
      await device.close();
    }
  } finally {
    await browser.close();
    await app.close();
  }
  return { files, errors };
}

/** @param {string} flag */
function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = resolve(arg("--out") ?? resolve(import.meta.dirname, "..", "tour"));
  const { errors } = await tour({
    out,
    scale: Number(arg("--scale") ?? 2),
    log: (line) => console.log(line),
  });
  console.log(`screenshots in ${out}`);
  if (errors.length) {
    console.error(`page errors:\n${errors.join("\n")}`);
    process.exitCode = 1;
  }
}
