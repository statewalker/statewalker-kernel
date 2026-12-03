import { approvalsSlot } from "@statewalker/system.security";
import { describe, expect, it } from "vitest";
import { command, fragment, lastReply, platform, until } from "./helpers.js";

const TODOS = "org.example.todos";
const APPROVAL_DIALOG = "system.agents/approval";
const APPROVAL_NOTIFICATION = "system.agents/approval-requested";

async function asking() {
  const items: string[] = [];
  const p = await platform([fragment(TODOS, [command("add-todo", "write")])], {
    [TODOS]: {
      "add-todo": ({ text }: { text: string }) => {
        items.push(text);
        return { count: items.length };
      },
    },
  });
  p.security.setPolicy({ actions: { write: "ask" } });
  const session = p.agents.start();
  const turn = session.send(`call ${TODOS}/add-todo {"text":"milk"}`);
  await until(() => p.dialogs.open().length === 1, "the approval dialog");
  return { ...p, items, session, turn };
}

describe("an approval", () => {
  it("is raised as a dialog and a notification, naming the tool and the session", async () => {
    const { dialogs, notifications, session } = await asking();
    const [dialog] = dialogs.open();
    const [notification] = notifications.open();
    expect(dialog?.id).toBe(APPROVAL_DIALOG);
    expect(notification?.id).toBe(APPROVAL_NOTIFICATION);
    for (const raised of [dialog, notification]) {
      expect(raised?.params).toMatchObject({
        tool: `${TODOS}/add-todo`,
        principal: `agent ${session.id}`,
        input: '{"text":"milk"}',
      });
    }
  });

  it("allowed in the dialog, resumes the turn and dismisses the notification", async () => {
    const { dialogs, notifications, items, session, turn } = await asking();
    dialogs.answer(dialogs.open()[0]?.request as number, { action: "allow" });
    await turn;
    expect(items).toEqual(["milk"]);
    expect(lastReply(session)).toBe(`${TODOS}/add-todo: {"count":1}`);
    expect(notifications.open()).toEqual([]);
  });

  it("denied from the notification, refuses the call and dismisses the dialog", async () => {
    const { dialogs, notifications, items, session, turn } = await asking();
    notifications.answer(notifications.open()[0]?.request as number, { action: "deny" });
    await turn;
    expect(items).toEqual([]);
    expect(lastReply(session)).toMatch(/add-todo failed: /);
    expect(dialogs.open()).toEqual([]);
  });

  it("dismissed in one place stays open in the other: an agent never waits unnoticed", async () => {
    const { dialogs, notifications, slots } = await asking();
    dialogs.answer(dialogs.open()[0]?.request as number, {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notifications.open()).toHaveLength(1);
    expect(slots.getSnapshot(approvalsSlot).size).toBe(1);
  });

  it("dismissed in both places, is denied: the turn ends instead of waiting unseen", async () => {
    const { dialogs, notifications, items, session, slots, turn } = await asking();
    dialogs.answer(dialogs.open()[0]?.request as number, {});
    notifications.answer(notifications.open()[0]?.request as number, {});
    await turn;
    expect(items).toEqual([]);
    expect(slots.getSnapshot(approvalsSlot).size).toBe(0);
    expect(lastReply(session)).toMatch(/add-todo failed: /);
  });

  it("answered elsewhere (the API), leaves both the dialog and the notification", async () => {
    const { dialogs, notifications, security, slots, turn } = await asking();
    const [request] = slots.getSnapshot(approvalsSlot).values();
    security.answer(request?.id as string, "allow");
    await turn;
    await until(
      () => dialogs.open().length === 0 && notifications.open().length === 0,
      "both dismissed",
    );
  });
});
