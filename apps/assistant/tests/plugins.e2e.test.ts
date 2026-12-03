// Seam 2 (statewalker/statewalker-root#271): agent plugins carried by fragments, workbench context
// on request, an agent's install proposal, and the assistant with system.agents turned off; in
// Chromium, in each launch configuration (browser, node, wrangler).
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Launched, launch } from "../scripts/launch.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const TODOS = "org.statewalker.todos";
const PLANNER = "org.statewalker.planner";
const PLUGIN = `${PLANNER}/planner`;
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

async function say(page: Page, text: string) {
  await chat(page).getByRole("textbox", { name: "Message" }).fill(text);
  await chat(page).getByRole("button", { name: "Send" }).click();
}

/** The agent's last reply, once the turn has ended. */
async function reply(page: Page): Promise<string> {
  await page.waitForFunction(() => {
    const session = window.platform.agents.sessions()[0];
    return (
      session !== undefined && !session.busy() && session.events().at(-1)?.type === "assistant"
    );
  });
  return chat(page).locator('[data-type="assistant"]').last().innerText();
}

const setPolicy = (page: Page, policy: unknown) =>
  page.evaluate((p) => window.platform.security.setPolicy(p as never), policy);

/** The Fragments view, opened from the activity bar. */
async function fragmentsView(page: Page) {
  await page.getByTestId("activitybar").getByRole("button", { name: "Fragments" }).click();
  const view = page.getByTestId("fragments-view");
  await view.waitFor();
  return view;
}

const enabled = (page: Page, id: string) =>
  page.evaluate(
    (i) => window.platform.kernel.slots.getSnapshot(window.platform.slots.enabled).has(i),
    id,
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

    it("installing a fragment adds its agent plugin to the session; removing it takes it away", async () => {
      const { page, errors } = await open(app);
      await expect(chat(page).getByTestId("chat-plugins").innerText()).resolves.toBe(
        "Plugins: none",
      );
      await say(page, "plugins");
      await expect(reply(page)).resolves.toBe("Agent: Plugins: none");

      // The user installs the planner from the catalog; the consent screen lists its plugin.
      const view = await fragmentsView(page);
      await view
        .getByTestId("fragment-available")
        .filter({ hasText: PLANNER })
        .getByRole("button", { name: "Install…" })
        .click();
      const consent = page.getByTestId("consent-dialog");
      await expect(consent.getByTestId("consent-agent-plugins").innerText()).resolves.toBe(
        "planner",
      );
      await consent.getByRole("button", { name: "Install" }).click();
      await consent.waitFor({ state: "detached" });

      await dockTab(page, "Chat").click();
      await chat(page).getByTestId("chat-plugins").getByText(PLUGIN).waitFor();
      await say(page, "plugins");
      await expect(reply(page)).resolves.toBe(`Agent: Plugins: ${PLUGIN}`);

      // Removed, its plugin leaves the running session.
      await dockTab(page, "Fragments").click();
      await view
        .getByTestId("fragment-entry")
        .filter({ hasText: PLANNER })
        .getByRole("button", { name: "Remove", exact: true })
        .click();
      await page.getByTestId("fragments-confirm").getByRole("button", { name: "Remove" }).click();
      await view.getByTestId("fragment-entry").filter({ hasText: PLANNER }).waitFor({
        state: "detached",
      });
      await dockTab(page, "Chat").click();
      await chat(page).getByTestId("chat-plugins").getByText("Plugins: none").waitFor();
      await say(page, "plugins");
      await expect(reply(page)).resolves.toBe("Agent: Plugins: none");
      await page.close();
      expect(errors).toEqual([]);
    });

    it("get-context returns only what views describe, when the agent asks", async () => {
      const { page, errors } = await open(app);
      await setPolicy(page, { actions: { read: "allow" } });
      await page.evaluate(() =>
        window.platform.commands.call("org.statewalker.todos/add-todo", { text: "milk" }),
      );
      // Nothing about the workbench reached the session before the call.
      await expect(
        page.evaluate(() => JSON.stringify(window.platform.agents.sessions()[0]?.events() ?? [])),
      ).resolves.not.toContain("milk");
      await say(page, "call system.workbench/get-context");
      const answer = await reply(page);
      expect(answer).toMatch(/^Agent: system\.workbench\/get-context: /);
      const context = JSON.parse(answer.slice(answer.indexOf(": {") + 2)) as {
        views: { view: string; description?: string; state?: unknown }[];
      };
      // The todos view describes itself; the chat view, open beside it, does not, so it is absent.
      expect(context).toEqual({
        views: [
          {
            view: `${TODOS}/todos`,
            title: "Todos",
            zone: "center",
            active: false,
            description: "The user's todo list",
            state: { items: ["milk"] },
          },
        ],
      });
      await page.close();
      expect(errors).toEqual([]);
    });

    it("an agent's install proposal always asks, then goes through the consent screen", async () => {
      const { page, errors } = await open(app);
      // Everything allowed: the proposal asks all the same.
      await setPolicy(page, { actions: { read: "allow", write: "allow", admin: "allow" } });
      await say(
        page,
        `call system.fragments/propose-install {"id":"${PLANNER}","reason":"to plan your day"}`,
      );
      const approval = page.getByRole("dialog", {
        name: "Allow system.fragments/propose-install?",
      });
      await approval.waitFor();
      await expect(enabled(page, PLANNER)).resolves.toBe(false);
      await approval.getByRole("button", { name: "Allow" }).click();

      // Allowed: the consent screen, with the agent's reason; nothing installed until the user accepts.
      const consent = page.getByTestId("consent-dialog");
      await expect(consent.getByTestId("consent-proposed-by").innerText()).resolves.toBe(
        "an agent: to plan your day",
      );
      await expect(consent.getByTestId("consent-agent-plugins").innerText()).resolves.toBe(
        "planner",
      );
      await expect(enabled(page, PLANNER)).resolves.toBe(false);
      await consent.getByRole("button", { name: "Install" }).click();
      await consent.waitFor({ state: "detached" });
      await expect(enabled(page, PLANNER)).resolves.toBe(true);

      await dockTab(page, "Chat").click();
      await expect(reply(page)).resolves.toBe(
        'Agent: system.fragments/propose-install: {"outcome":"installed"}',
      );
      await chat(page).getByTestId("chat-plugins").getByText(PLUGIN).waitFor();
      await page.close();
      expect(errors).toEqual([]);
    });

    it("declining the proposal's consent screen installs nothing", async () => {
      const { page } = await open(app);
      await setPolicy(page, { actions: { admin: "allow" } });
      await say(page, `call system.fragments/propose-install {"id":"${PLANNER}"}`);
      const approval = page.getByRole("dialog", {
        name: "Allow system.fragments/propose-install?",
      });
      await approval.getByRole("button", { name: "Allow" }).click();
      const consent = page.getByTestId("consent-dialog");
      await consent.getByRole("button", { name: "Decline" }).click();
      await dockTab(page, "Chat").click();
      await expect(reply(page)).resolves.toBe(
        'Agent: system.fragments/propose-install: {"outcome":"declined"}',
      );
      await expect(enabled(page, PLANNER)).resolves.toBe(false);
      await page.close();
    });

    it("with system.agents turned off, the rest of the assistant works, and stays so after a reload", async () => {
      const { page, errors } = await open(app);
      const view = await fragmentsView(page);
      const agents = view.getByTestId("optional-fragment").filter({ hasText: "system.agents" });
      await agents.getByRole("button", { name: "Turn off" }).click();
      await agents.getByRole("button", { name: "Turn on" }).waitFor();
      await expect(enabled(page, "system.agents")).resolves.toBe(false);

      // The chat says agents are off; the todos, the commands and the workbench work.
      await dockTab(page, "Chat").click();
      await chat(page).getByTestId("chat-off").waitFor();
      await page.evaluate(() =>
        window.platform.commands.call("org.statewalker.todos/add-todo", { text: "bread" }),
      );
      await dockTab(page, "Todos").click();
      await page.getByTestId("todo-items").getByText("bread").waitFor();
      await page.getByTestId("todos").getByRole("button", { name: "Clear" }).click();
      await page.getByTestId("todos").getByText("Nothing to do.").waitFor();
      await expect(page.evaluate(() => window.platform.agents.available())).resolves.toBe(false);

      // A reload keeps AI off.
      await page.reload();
      await page.waitForFunction(() => window.platform !== undefined);
      await dockTab(page, "Chat").click(); // the saved layout has the todos in front
      await chat(page).getByTestId("chat-off").waitFor();
      await expect(enabled(page, "system.agents")).resolves.toBe(false);

      // Turned on again, the chat has a session.
      const again = await fragmentsView(page);
      await again
        .getByTestId("optional-fragment")
        .filter({ hasText: "system.agents" })
        .getByRole("button", { name: "Turn on" })
        .click();
      await dockTab(page, "Chat").click();
      await chat(page).getByRole("textbox", { name: "Message" }).waitFor();
      await say(page, "hello");
      await expect(reply(page)).resolves.toBe("Agent: You said: hello");
      await page.close();
      expect(errors).toEqual([]);
    });
  });
}
