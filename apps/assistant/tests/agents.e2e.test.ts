// Seam 2 (statewalker/statewalker-root#269, the agents tracer): the assistant in Chromium, in each
// launch configuration (browser, node, wrangler). An agent session (system.agents, the fake model)
// gets the agent-exposed commands as tools, and its tool calls follow the user's Allow/Ask/Block
// policy (system.security), an Ask raised as a dialog and a notification wherever the user is.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const TODOS = "org.statewalker.todos";
const ADD = `${TODOS}/add-todo`;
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

/** The app opened in a fresh profile, the chat view showing. */
async function open(app: Launched): Promise<{ page: Page; errors: string[] }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(app.url);
  await page.waitForFunction(() => window.platform !== undefined);
  await page.getByTestId("chat").waitFor();
  return { page, errors };
}

const chat = (page: Page) => page.getByTestId("chat");
const dockTab = (page: Page, title: string) => page.locator(".dv-tab", { hasText: title });

/** Type a message in the chat and send it. */
async function say(page: Page, text: string) {
  await chat(page).getByRole("textbox", { name: "Message" }).fill(text);
  await chat(page).getByRole("button", { name: "Send" }).click();
}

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

const todos = (page: Page) =>
  page.evaluate(() =>
    window.platform.commands.call<{ items: string[] }>("org.statewalker.todos/list-todos"),
  );

const setPolicy = (page: Page, policy: unknown) =>
  page.evaluate((p) => window.platform.security.setPolicy(p as never), policy);

for (const mode of ["browser", "node", "wrangler"] as const) {
  describe.skipIf(mode === "wrangler" && !HAS_WRANGLER)(`launch configuration: ${mode}`, () => {
    let app: Launched;
    beforeAll(async () => {
      app = await launch(mode);
    }, 120_000);
    afterAll(async () => {
      await app?.close();
    });

    it("offers only the agent-exposed commands as tools", async () => {
      const { page, errors } = await open(app);
      const shown = await chat(page).getByTestId("chat-tools").innerText();
      expect(shown).toContain(`${TODOS}/list-todos, ${ADD}`);
      expect(shown).not.toContain("clear-todos");
      const tools = await page.evaluate(() =>
        window.platform.agents
          .sessions()[0]
          ?.tools()
          .map((t) => t.id),
      );
      // The todos' agent-exposed commands (core fragments may expose their own, as system.tasks).
      expect(tools?.filter((id) => id.startsWith(TODOS))).toEqual([`${TODOS}/list-todos`, ADD]);
      // clear-todos is a command on the bus, for the user, but no tool.
      await expect(
        page.evaluate(() => window.platform.commands.get("org.statewalker.todos/clear-todos")?.id),
      ).resolves.toBe(`${TODOS}/clear-todos`);
      await page.close();
      expect(errors).toEqual([]);
    });

    it("the fake model calls an agent-exposed command; an unexposed one is refused unrun", async () => {
      const { page, errors } = await open(app);
      await setPolicy(page, { actions: { read: "allow", write: "allow" } });
      await say(page, `call ${ADD} {"text":"milk"}`);
      await expect(reply(page)).resolves.toBe(`Agent: ${ADD}: {"count":1}`);
      await expect(todos(page)).resolves.toEqual({ items: ["milk"] });
      await dockTab(page, "Todos").click();
      await page.getByTestId("todo-items").getByText("milk").waitFor();
      await dockTab(page, "Chat").click();

      await say(page, `call ${TODOS}/clear-todos`);
      await expect(reply(page)).resolves.toMatch(
        /clear-todos failed: .*is not a tool of this session/,
      );
      await expect(todos(page)).resolves.toEqual({ items: ["milk"] });
      await page.close();
      expect(errors).toEqual([]);
    });

    it("Allow runs the call; Block refuses it", async () => {
      const { page } = await open(app);
      await setPolicy(page, { tools: { [ADD]: "block" } });
      await say(page, `call ${ADD} {"text":"bread"}`);
      await expect(reply(page)).resolves.toMatch(new RegExp(`^Agent: ${ADD} failed: `));
      await expect(chat(page).locator('[data-type="tool-error"]').innerText()).resolves.toContain(
        "forbidden",
      );
      await expect(todos(page)).resolves.toEqual({ items: [] });
      await setPolicy(page, { tools: { [ADD]: "allow" } });
      await say(page, `call ${ADD} {"text":"bread"}`);
      await expect(reply(page)).resolves.toBe(`Agent: ${ADD}: {"count":1}`);
      await expect(todos(page)).resolves.toEqual({ items: ["bread"] });
      await page.close();
    });

    it("Ask shows the approval in another view; approving resumes the turn", async () => {
      const { page, errors } = await open(app);
      await setPolicy(page, { actions: { write: "ask" } });
      // The user moves to another view while the agent works: its approval reaches them there.
      await dockTab(page, "Todos").click();
      await chat(page).waitFor({ state: "hidden" });
      await page.evaluate((text) => {
        void window.platform.agents.sessions()[0]?.send(text);
      }, `call ${ADD} {"text":"eggs"}`);
      const dialog = page.getByRole("dialog", { name: `Allow ${ADD}?` });
      await dialog.waitFor();
      await expect(dialog.innerText()).resolves.toContain('{"text":"eggs"}');
      const toast = page
        .getByTestId("notification")
        .filter({ hasText: "An agent waits for your approval" });
      await toast.waitFor();
      await expect(todos(page)).resolves.toEqual({ items: [] });
      await dialog.getByRole("button", { name: "Allow" }).click();
      await page.getByTestId("todo-items").getByText("eggs").waitFor();
      await toast.waitFor({ state: "detached" });
      await dockTab(page, "Chat").click();
      await expect(reply(page)).resolves.toBe(`Agent: ${ADD}: {"count":1}`);
      await expect(chat(page).locator('[data-type="approval"]').innerText()).resolves.toContain(
        "waits for your approval",
      );
      await page.close();
      expect(errors).toEqual([]);
    });

    it("Ask answered from the notification, the dialog dismissed and the chat closed: the session goes on without its view", async () => {
      const { page } = await open(app);
      await setPolicy(page, { actions: { write: "ask" } });
      await say(page, `call ${ADD} {"text":"tea"}`);
      // The chat view closes; the session and its waiting call stay in system.agents.
      await page.evaluate(() => window.platform.workbench.close("org.statewalker.chat/chat"));
      await chat(page).waitFor({ state: "detached" });
      // Escape dismisses the dialog; the notification stays, so the agent does not wait unnoticed.
      const dialog = page.getByRole("dialog", { name: `Allow ${ADD}?` });
      await dialog.waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      const toast = page
        .getByTestId("notification")
        .filter({ hasText: "An agent waits for your approval" });
      await toast.getByRole("button", { name: "Deny" }).click();
      await toast.waitFor({ state: "detached" });
      await expect(todos(page)).resolves.toEqual({ items: [] });
      // Reopened, the chat shows the same session: the call was refused, the turn ended.
      await page.getByTestId("activitybar").getByRole("button", { name: "Chat" }).click();
      await expect(reply(page)).resolves.toMatch(new RegExp(`^Agent: ${ADD} failed: `));
      await page.close();
    });
  });
}
