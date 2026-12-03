// Seam 2 (statewalker/statewalker-root#270): A2UI surfaces from agents and server halves in the
// assistant, in Chromium, in each launch configuration (browser, node, wrangler). The fake model's
// `call system.agents/ask-user …` asks the user through a surface shown over any view, which the
// user answers in place or pops out into the dock; the tally fragment's server half places its own
// surface, whose events reach it.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const ASK = "system.agents/ask-user";
const TALLY = "org.statewalker.tally";
const HAS_WRANGLER = existsSync(join(ROOT, "node_modules", ".bin", "wrangler"));

let browser: Browser;
beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html"))) {
    throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/assistant first`);
  }
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

/** The app opened in a fresh profile, the chat view showing, reads allowed. */
async function open(app: Launched): Promise<{ page: Page; errors: string[] }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(app.url);
  await page.waitForFunction(() => window.platform !== undefined);
  await page.getByTestId("chat").waitFor();
  await page.evaluate(() => window.platform.security.setPolicy({ actions: { read: "allow" } }));
  return { page, errors };
}

const chat = (page: Page) => page.getByTestId("chat");
const dockTab = (page: Page, title: string) => page.locator(".dv-tab", { hasText: title });

/** The agent's message, sent without waiting for the turn (it waits for the user). */
const agentSays = (page: Page, text: string) =>
  page.evaluate((t) => {
    void window.platform.agents.sessions()[0]?.send(t);
  }, text);

/** The agent's last reply, once the turn has ended. */
async function reply(page: Page): Promise<string> {
  await page.waitForFunction(() => {
    const session = window.platform.agents.sessions()[0];
    return session !== undefined && !session.busy() && session.events().length > 0;
  });
  const last = chat(page).locator('[data-type="assistant"]').last();
  await last.waitFor();
  return last.innerText();
}

/** The tool result in the agent's reply: the JSON after `<tool>: `. */
function result(text: string): Record<string, unknown> {
  const prefix = `Agent: ${ASK}: `;
  if (!text.startsWith(prefix)) throw new Error(`not an ask-user result: ${text}`);
  return JSON.parse(text.slice(prefix.length));
}

/** The surfaces ask-user placed in system.a2ui. */
const askSurfaces = (page: Page) =>
  page.evaluate(() =>
    window.platform.a2ui
      .surfaces()
      .filter((s) => s.id.startsWith("ask-"))
      .map((s) => s.id),
  );

for (const mode of ["browser", "node", "wrangler"] as const) {
  describe.skipIf(mode === "wrangler" && !HAS_WRANGLER)(`launch configuration: ${mode}`, () => {
    let app: Launched;
    beforeAll(async () => {
      app = await launch(mode);
    }, 120_000);
    afterAll(async () => {
      await app?.close();
    });

    it("the fake model's ask-user shows a form over another view; the answer returns to the turn", async () => {
      const { page, errors } = await open(app);
      // The user is in the Todos view while the agent asks.
      await dockTab(page, "Todos").click();
      await chat(page).waitFor({ state: "hidden" });
      await agentSays(page, `call ${ASK} {"title":"Your name","question":"What is your name?"}`);
      const question = page.getByRole("dialog", { name: "Your name" });
      await question.getByText("What is your name?").waitFor();
      await page.getByTestId("todos").waitFor();
      await question.getByLabel("Answer").fill("Ada");
      await question.getByRole("button", { name: "Submit" }).click();
      await question.waitFor({ state: "detached" });
      await dockTab(page, "Chat").click();
      expect(result(await reply(page))).toEqual({
        status: "answered",
        action: "submit",
        values: { answer: "Ada" },
      });
      await expect(chat(page).locator('[data-type="question"]').innerText()).resolves.toContain(
        "Your name: waits for your answer",
      );
      await expect(askSurfaces(page)).resolves.toEqual([]);
      await page.close();
      expect(errors).toEqual([]);
    });

    it("the user pops the question out into the dock and answers it there", async () => {
      const { page, errors } = await open(app);
      await agentSays(
        page,
        `call ${ASK} {"title":"Trip","fields":{"city":{"label":"City"},"plane":{"type":"boolean","label":"By plane"}}}`,
      );
      const question = page.getByRole("dialog", { name: "Trip" });
      await question.getByRole("button", { name: "Pop out" }).click();
      await dockTab(page, "Trip").waitFor();
      const [id] = await askSurfaces(page);
      const docked = page.locator(`[data-surface-view="${id}"][data-where="dock"]`);
      await docked.getByLabel("City").fill("Lisbon");
      await docked.getByLabel("By plane").check();
      await docked.getByRole("button", { name: "Submit" }).click();
      // Answered, the surface leaves the dock and the question leaves the screen.
      await dockTab(page, "Trip").waitFor({ state: "detached" });
      await question.waitFor({ state: "detached" });
      await dockTab(page, "Chat").click();
      expect(result(await reply(page))).toEqual({
        status: "answered",
        action: "submit",
        values: { city: "Lisbon", plane: true },
      });
      await page.close();
      expect(errors).toEqual([]);
    });

    it("an agent surface with an unknown component or raw HTML is refused, never shown", async () => {
      const { page, errors } = await open(app);
      for (const components of [
        [
          { id: "root", component: "Column", children: ["x"] },
          { id: "x", component: "Html", html: "<img src=x onerror=alert(1)>" },
        ],
        [
          {
            id: "root",
            component: "Text",
            text: "hi",
            dangerouslySetInnerHTML: { __html: "<script>alert(1)</script>" },
          },
        ],
      ]) {
        await agentSays(
          page,
          `call ${ASK} ${JSON.stringify({ title: "Bad", surface: { components } })}`,
        );
        expect(result(await reply(page))).toMatchObject({ status: "refused" });
        await expect(page.getByTestId("questions").count()).resolves.toBe(0);
        await expect(askSurfaces(page)).resolves.toEqual([]);
      }
      await expect(page.locator("img[src=x]").count()).resolves.toBe(0);
      await page.close();
      expect(errors).toEqual([]);
    });

    it("a server half's surface renders, and its events reach the server half", async () => {
      const { page, errors } = await open(app);
      await page.evaluate((id) => window.platform.workbench.open(`${id}/tally`), TALLY);
      const surface = page.locator(`[data-surface-view="${TALLY}/tally"][data-where="inline"]`);
      await surface.getByText(/^Count: \d+$/).waitFor();
      await expect(
        page.evaluate(
          (id) => window.platform.a2ui.surfaces().find((s) => s.id === `${id}/tally`)?.origin,
          TALLY,
        ),
      ).resolves.toBe("server");
      await surface.getByRole("button", { name: "Reset" }).click();
      await surface.getByText("Count: 0").waitFor();
      await surface.getByRole("button", { name: "+1" }).click();
      await surface.getByText("Count: 1").waitFor();
      await surface.getByRole("button", { name: "+1" }).click();
      await surface.getByText("Count: 2").waitFor();
      // The server half took each event, in order.
      const state = await page.evaluate(async (id) => {
        const response = await fetch(new URL(`fragments/${id}/state`, document.baseURI));
        return (await response.json()) as { count: number; events: string[] };
      }, TALLY);
      expect(state.count).toBe(2);
      expect(state.events.slice(-3)).toEqual(["reset", "increment", "increment"]);
      await page.close();
      expect(errors).toEqual([]);
    });
  });
}
