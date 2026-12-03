import { approvalsSlot } from "@statewalker/system.security";
import { describe, expect, it } from "vitest";
import { command, eventsOf, fragment, lastReply, platform, until } from "./helpers.js";

const TODOS = "org.example.todos";
/** system.agents' own tool, offered to every session (humans are tools). */
const ASK = "system.agents/ask-user";
const todos = () =>
  fragment(TODOS, [
    command("list-todos", "read"),
    command("add-todo", "write"),
    command("clear-todos", undefined),
  ]);

function todoHandlers() {
  const items: string[] = [];
  return {
    items,
    handlers: {
      [TODOS]: {
        "list-todos": () => ({ items: [...items] }),
        "add-todo": ({ text }: { text: string }) => {
          items.push(text);
          return { count: items.length };
        },
        "clear-todos": () => {
          items.length = 0;
          return {};
        },
      },
    },
  };
}

describe("tools", () => {
  it("are the agent-exposed commands only, as harness tools with provider-safe names", async () => {
    const { handlers } = todoHandlers();
    const { agents } = await platform([todos()], handlers);
    const session = agents.start();
    const ids = session.tools().map((t) => t.id);
    expect(ids).toEqual([ASK, `${TODOS}/list-todos`, `${TODOS}/add-todo`]);
    expect(ids).not.toContain(`${TODOS}/clear-todos`);
    expect(session.tools()[1]).toMatchObject({
      name: "org_example_todos__list-todos",
      action: "read",
      description: "The list-todos command",
    });
  });

  it("follow the bus: a disabled fragment's commands leave the tools", async () => {
    const { handlers } = todoHandlers();
    const { agents, kernel } = await platform([todos()], handlers);
    const session = agents.start();
    await kernel.disable(TODOS);
    expect(session.tools().map((t) => t.id)).toEqual([ASK]);
    await kernel.enable(TODOS);
    expect(session.tools().map((t) => t.id)).toContain(`${TODOS}/list-todos`);
  });
});

describe("a turn with the fake model", () => {
  it("calls an agent-exposed command and reports its result", async () => {
    const { handlers, items } = todoHandlers();
    const { agents, security } = await platform([todos()], handlers);
    security.setPolicy({ actions: { read: "allow", write: "allow" } });
    const session = agents.start();
    await session.send(`call ${TODOS}/add-todo {"text":"milk"}`);
    expect(items).toEqual(["milk"]);
    expect(eventsOf(session, "tool-call")[0]).toMatchObject({
      tool: `${TODOS}/add-todo`,
      input: { text: "milk" },
    });
    expect(eventsOf(session, "tool-result")[0]).toMatchObject({
      tool: `${TODOS}/add-todo`,
      output: { count: 1 },
    });
    expect(lastReply(session)).toBe(`${TODOS}/add-todo: {"count":1}`);
    expect(session.events().map((e) => e.type)).toEqual([
      "user",
      "tool-call",
      "tool-result",
      "assistant",
    ]);
  });

  it("refuses an unexposed command: it is not a tool, and it never runs", async () => {
    const { handlers, items } = todoHandlers();
    items.push("keep me");
    const { agents, security } = await platform([todos()], handlers);
    security.setPolicy({ actions: { read: "allow", write: "allow", admin: "allow" } });
    const session = agents.start();
    await session.send(`call ${TODOS}/clear-todos`);
    expect(items).toEqual(["keep me"]);
    expect(eventsOf(session, "tool-error")[0]).toMatchObject({ kind: "unknown-tool" });
    expect(lastReply(session)).toMatch(/clear-todos failed: .*not a tool/);
  });

  it("lists its tools and answers plain text", async () => {
    const { handlers } = todoHandlers();
    const { agents } = await platform([todos()], handlers);
    const session = agents.start();
    await session.send("tools");
    expect(lastReply(session)).toBe(`Tools: ${ASK}, ${TODOS}/list-todos, ${TODOS}/add-todo`);
    await session.send("hello");
    expect(lastReply(session)).toBe("You said: hello");
  });

  it("follows events as they come: observe is called at once, after each, and when the turn ends", async () => {
    const { handlers } = todoHandlers();
    const { agents } = await platform([todos()], handlers);
    const session = agents.start();
    const seen: [number, boolean][] = [];
    const stop = session.observe((events) => seen.push([events.length, session.busy()]));
    await session.send("hello");
    stop();
    expect(seen).toEqual([
      [0, false],
      [1, true],
      [2, true],
      [2, false],
    ]);
  });
});

describe("the user's policy", () => {
  it("Allow runs the call; Block refuses it and the model is told", async () => {
    const { handlers, items } = todoHandlers();
    const { agents, security } = await platform([todos()], handlers);
    const session = agents.start();
    security.setPolicy({ tools: { [`${TODOS}/add-todo`]: "block" } });
    await session.send(`call ${TODOS}/add-todo {"text":"milk"}`);
    expect(items).toEqual([]);
    expect(eventsOf(session, "tool-error")[0]).toMatchObject({ kind: "forbidden" });
    expect(lastReply(session)).toMatch(new RegExp(`^${TODOS}/add-todo failed: `));
    security.setPolicy({ tools: { [`${TODOS}/add-todo`]: "allow" } });
    await session.send(`call ${TODOS}/add-todo {"text":"milk"}`);
    expect(items).toEqual(["milk"]);
  });

  it("Ask suspends the turn until the user answers, and the session says it waits", async () => {
    const { handlers, items } = todoHandlers();
    const { agents, security, slots } = await platform([todos()], handlers);
    security.setPolicy({ actions: { write: "ask" } });
    const session = agents.start();
    const turn = session.send(`call ${TODOS}/add-todo {"text":"milk"}`);
    await until(() => slots.getSnapshot(approvalsSlot).size === 1, "the approval");
    const [request] = slots.getSnapshot(approvalsSlot).values();
    expect(request?.principal).toEqual({ kind: "agent", id: session.id });
    await until(() => eventsOf(session, "approval").length === 1, "the approval event");
    expect(session.busy()).toBe(true);
    expect(items).toEqual([]);
    security.answer(request?.id as string, "allow");
    await turn;
    expect(items).toEqual(["milk"]);
    expect(session.busy()).toBe(false);
    expect(lastReply(session)).toBe(`${TODOS}/add-todo: {"count":1}`);
  });

  it("each step's capability grants only the tools offered then, and is revoked after the turn", async () => {
    const { handlers } = todoHandlers();
    const { agents, security, bus } = await platform([todos()], handlers);
    security.setPolicy({ actions: { read: "allow", write: "allow" } });
    const issued: { capability: string; permissions: readonly string[] }[] = [];
    const issue = security.issue.bind(security);
    security.issue = (principal, grant) => {
      const capability = issue(principal, grant);
      issued.push({ capability, permissions: grant?.permissions ?? [] });
      return capability;
    };
    const session = agents.start({ mode: "read-only" });
    await session.send(`call ${TODOS}/list-todos`);
    expect(issued.map((i) => i.permissions)).toEqual([
      [`tools.use:${ASK}`, `tools.use:${TODOS}/list-todos`],
      [`tools.use:${ASK}`, `tools.use:${TODOS}/list-todos`],
    ]);
    for (const { capability } of issued) {
      await expect(
        bus.call(`${TODOS}/list-todos`, {}, { caller: { capability } }),
      ).rejects.toMatchObject({ kind: "forbidden" });
    }
  });

  it("a capability lives for one turn: closing the session refuses its waiting call", async () => {
    const { handlers, items } = todoHandlers();
    const { agents, security, slots } = await platform([todos()], handlers);
    security.setPolicy({ actions: { write: "ask" } });
    const session = agents.start();
    const turn = session.send(`call ${TODOS}/add-todo {"text":"milk"}`);
    await until(() => slots.getSnapshot(approvalsSlot).size === 1, "the approval");
    session.close();
    await turn;
    expect(items).toEqual([]);
    expect(slots.getSnapshot(approvalsSlot).size).toBe(0);
    expect(agents.sessions()).toEqual([]);
  });
});

describe("modes", () => {
  it("read-only offers only read tools; default offers them all", async () => {
    const { handlers, items } = todoHandlers();
    const { agents, security } = await platform([todos()], handlers);
    security.setPolicy({ actions: { read: "allow", write: "allow" } });
    const session = agents.start();
    expect(session.mode()).toBe("default");
    expect(agents.modes).toEqual(["default", "read-only"]);
    session.setMode("read-only");
    expect(session.tools().map((t) => t.id)).toEqual([ASK, `${TODOS}/list-todos`]);
    expect(eventsOf(session, "mode")).toEqual([{ type: "mode", mode: "read-only" }]);
    await session.send(`call ${TODOS}/add-todo {"text":"milk"}`);
    expect(items).toEqual([]);
    expect(eventsOf(session, "tool-error")[0]).toMatchObject({ kind: "unknown-tool" });
    session.setMode("default");
    await session.send(`call ${TODOS}/add-todo {"text":"milk"}`);
    expect(items).toEqual(["milk"]);
    expect(() => session.setMode("yolo" as never)).toThrow(/unknown mode/);
  });
});

describe("the fragment's lifecycle", () => {
  it("starts no session while inactive, and closes its sessions when deactivated", async () => {
    const { handlers } = todoHandlers();
    const { agents, kernel } = await platform([todos()], handlers);
    const session = agents.start();
    await kernel.disable("system.agents");
    expect(agents.sessions()).toEqual([]);
    await expect(session.send("hello")).rejects.toThrow(/closed/);
    expect(() => agents.start()).toThrow(/not active/);
  });

  it("lists its sessions and tells observers when one starts or closes", async () => {
    const { handlers } = todoHandlers();
    const { agents } = await platform([todos()], handlers);
    const counts: number[] = [];
    const stop = agents.observe((sessions) => counts.push(sessions.length));
    const a = agents.start();
    agents.start();
    a.close();
    stop();
    expect(counts).toEqual([0, 1, 2, 1]);
    expect(agents.session(a.id)).toBeUndefined();
  });
});
