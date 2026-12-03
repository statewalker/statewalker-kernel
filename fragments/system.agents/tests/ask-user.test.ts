// Seam 1: humans are tools (spec statewalker/statewalker-root#215, ADR
// 2026-11-21-commands-exposures-and-agents §6). `system.agents/ask-user` is an agent tool of
// action `read`: it places an A2UI surface (the agent's own, or a form generated from a question
// schema) through system.a2ui, as the agent's surface, and the user's answer is the tool's result.
// With no view following the questions (headless), it answers "unavailable".
import { describe, expect, it } from "vitest";
import type { AgentQuestion } from "../src/index.js";
import { eventsOf, lastReply, platform, until } from "./helpers.js";

const ASK = "system.agents/ask-user";

/** The platform with reads allowed, and a session; `follow` attaches a view to the questions. */
async function asking(options: { follow?: boolean; surfaces?: boolean } = {}) {
  const p = await platform([], {}, options.surfaces === false ? { surfaces: false } : {});
  p.security.setPolicy({ actions: { read: "allow" } });
  const shown: (readonly AgentQuestion[])[] = [];
  if (options.follow !== false) p.agents.observeQuestions((questions) => shown.push(questions));
  const session = p.agents.start();
  return { ...p, session, shown };
}

/** The result the fake model reports for ask-user: the JSON after `<tool>: `. */
function result(reply: string | undefined): Record<string, unknown> {
  const prefix = `${ASK}: `;
  if (!reply?.startsWith(prefix)) throw new Error(`not an ask-user result: ${reply}`);
  return JSON.parse(reply.slice(prefix.length));
}

/** Wait for the one question waiting, and its surface. */
async function question(p: Awaited<ReturnType<typeof asking>>) {
  await until(() => p.agents.questions().length === 1, "the question");
  const [asked] = p.agents.questions() as [AgentQuestion];
  const surface = p.a2ui?.surface(asked.surfaceId);
  if (!surface) throw new Error("no surface for the question");
  return { asked, surface };
}

describe("system.agents/ask-user", () => {
  it("is an agent tool of action read, so even the read-only mode offers it", async () => {
    const { session } = await asking();
    session.setMode("read-only");
    expect(session.tools().find((t) => t.id === ASK)).toMatchObject({ action: "read" });
  });

  it("headless (no view follows the questions), answers unavailable and shows nothing", async () => {
    const p = await asking({ follow: false });
    await p.session.send(`call ${ASK} {"question":"Your name?"}`);
    expect(result(lastReply(p.session))).toMatchObject({ status: "unavailable" });
    expect(p.a2ui?.surfaces()).toEqual([]);
  });

  it("with no surface renderer at all, answers unavailable", async () => {
    const p = await asking({ surfaces: false });
    await p.session.send(`call ${ASK} {"question":"Your name?"}`);
    expect(result(lastReply(p.session))).toMatchObject({ status: "unavailable" });
  });

  it("asks a question schema as a generated form; the user's answer returns to the turn", async () => {
    const p = await asking();
    const turn = p.session.send(
      `call ${ASK} {"title":"Trip","question":"Where to?","fields":{"city":{"type":"string","label":"City"},"nights":{"type":"number","label":"Nights","default":2},"flight":{"type":"boolean","label":"By plane"}}}`,
    );
    const { asked, surface } = await question(p);
    expect(asked).toMatchObject({ title: "Trip", session: p.session.id });
    expect(p.shown.at(-1)).toEqual([asked]);
    // An agent's surface, in system.a2ui, with the platform's form fields.
    expect(p.a2ui?.surfaces()).toEqual([
      { id: asked.surfaceId, origin: "agent", title: "Trip", placement: "inline" },
    ]);
    const types = ["city", "nights", "flight"].map(
      (name) => surface.componentsModel.get(`field_${name}`)?.type,
    );
    expect(types).toEqual(["TextField", "TextField", "CheckBox"]);
    expect(eventsOf(p.session, "question")).toEqual([
      expect.objectContaining({ tool: ASK, question: asked.id, title: "Trip" }),
    ]);
    // The user fills it in and submits.
    surface.dataModel.set("/city", "Lisbon");
    surface.dataModel.set("/nights", "3");
    surface.dataModel.set("/flight", true);
    await surface.dispatchAction({ event: { name: "submit", context: {} } }, "submit");
    await turn;
    expect(result(lastReply(p.session))).toEqual({
      status: "answered",
      action: "submit",
      values: { city: "Lisbon", nights: 3, flight: true },
    });
    // Answered, the question and its surface go.
    expect(p.agents.questions()).toEqual([]);
    expect(p.a2ui?.surfaces()).toEqual([]);
  });

  it("a question alone gets one text field", async () => {
    const p = await asking();
    const turn = p.session.send(`call ${ASK} {"question":"Your name?"}`);
    const { surface } = await question(p);
    expect(surface.componentsModel.get("field_answer")?.type).toBe("TextField");
    surface.dataModel.set("/answer", "Ada");
    await surface.dispatchAction({ event: { name: "submit", context: {} } }, "submit");
    await turn;
    expect(result(lastReply(p.session))).toMatchObject({ values: { answer: "Ada" } });
  });

  it("places the agent's own surface; its button's action answers with the data model", async () => {
    const p = await asking();
    const surface = {
      components: [
        { id: "root", component: "Column", children: ["q", "yes", "no"] },
        { id: "q", component: "Text", text: "Delete 3 files?" },
        {
          id: "yes",
          component: "Button",
          child: "yes_label",
          action: { event: { name: "yes", context: { sure: true } } },
        },
        { id: "yes_label", component: "Text", text: "Yes" },
        { id: "no", component: "Button", child: "no_label", action: { event: { name: "no" } } },
        { id: "no_label", component: "Text", text: "No" },
      ],
      dataModel: { files: 3 },
    };
    const turn = p.session.send(`call ${ASK} ${JSON.stringify({ title: "Delete?", surface })}`);
    const { surface: model } = await question(p);
    await model.dispatchAction({ event: { name: "yes", context: { sure: true } } }, "yes");
    await turn;
    expect(result(lastReply(p.session))).toEqual({
      status: "answered",
      action: "yes",
      context: { sure: true },
      values: { files: 3 },
    });
  });

  it("refuses an agent surface with an unknown component or raw HTML, and shows nothing", async () => {
    const p = await asking();
    for (const components of [
      [
        { id: "root", component: "Column", children: ["x"] },
        { id: "x", component: "Html", html: "<script>alert(1)</script>" },
      ],
      [
        {
          id: "root",
          component: "Text",
          text: "hi",
          dangerouslySetInnerHTML: { __html: "<img src=x onerror=alert(1)>" },
        },
      ],
    ]) {
      await p.session.send(`call ${ASK} ${JSON.stringify({ surface: { components } })}`);
      const answer = result(lastReply(p.session));
      expect(answer.status).toBe("refused");
      expect((answer.errors as string[]).length).toBeGreaterThan(0);
      expect(p.a2ui?.surfaces()).toEqual([]);
      expect(p.agents.questions()).toEqual([]);
    }
    expect(p.shown.every((q) => q.length === 0)).toBe(true);
  });

  it("refuses input that is neither a question nor a surface", async () => {
    const p = await asking();
    await p.session.send(`call ${ASK} {"title":"Nothing"}`);
    expect(result(lastReply(p.session))).toMatchObject({ status: "refused" });
  });

  it("dismissed by the user, tells the agent so, and the surface goes", async () => {
    const p = await asking();
    const turn = p.session.send(`call ${ASK} {"question":"Your name?"}`);
    const { asked } = await question(p);
    p.agents.dismissQuestion(asked.id);
    await turn;
    expect(result(lastReply(p.session))).toEqual({ status: "dismissed" });
    expect(p.a2ui?.surfaces()).toEqual([]);
  });

  it("a question whose surface is removed elsewhere is dismissed", async () => {
    const p = await asking();
    const turn = p.session.send(`call ${ASK} {"question":"Your name?"}`);
    const { asked } = await question(p);
    p.a2ui?.delete(asked.surfaceId);
    await turn;
    expect(result(lastReply(p.session))).toEqual({ status: "dismissed" });
    expect(p.agents.questions()).toEqual([]);
  });

  it("closing the session withdraws its question and its surface", async () => {
    const p = await asking();
    void p.session.send(`call ${ASK} {"question":"Your name?"}`);
    await question(p);
    p.session.close();
    await until(() => p.agents.questions().length === 0, "the question withdrawn");
    expect(p.a2ui?.surfaces()).toEqual([]);
  });

  it("deactivating system.agents withdraws every question", async () => {
    const p = await asking();
    void p.session.send(`call ${ASK} {"question":"Your name?"}`);
    await question(p);
    await p.kernel.disable("system.agents");
    await until(() => p.agents.questions().length === 0, "the questions withdrawn");
    expect(p.a2ui?.surfaces()).toEqual([]);
  });

  it("closing the session while the surface is being placed withdraws it once placed", async () => {
    const p = await asking();
    const a2ui = p.a2ui as NonNullable<typeof p.a2ui>;
    // system.a2ui waits for its catalog before placing: hold the placement until released.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const process = a2ui.process.bind(a2ui);
    (a2ui as { process: typeof a2ui.process }).process = async (messages, options) => {
      await held;
      return process(messages, options);
    };
    const turn = p.session.send(`call ${ASK} {"question":"Your name?"}`);
    await until(() => eventsOf(p.session, "tool-call").length === 1, "the call");
    p.session.close();
    release();
    await turn;
    await until(() => a2ui.surfaces().length === 0, "the surface withdrawn");
    expect(p.agents.questions()).toEqual([]);
    expect(p.shown.every((q) => q.length === 0)).toBe(true);
  });
});
