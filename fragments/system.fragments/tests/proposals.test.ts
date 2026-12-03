// Seam 1 (statewalker-root#271): an agent proposes an install through `system.fragments/propose-install`,
// a command that always asks the user (whatever the policy allows), and the install still goes
// through the consent screen: the proposal is the consent summary the user accepts or declines.
// And the platform's optional fragment (system.agents) is enabled and disabled here.
import { createKernel, enabledFragmentsSlot, type FragmentFiles } from "@statewalker/kernel.core";
import { Slots } from "@statewalker/shared-slots";
import {
  createSystemCommands,
  SYSTEM_COMMANDS_ID,
  systemCommandsArchive,
} from "@statewalker/system.commands";
import {
  approvalsSlot,
  createSystemSecurity,
  SYSTEM_SECURITY_ID,
  systemSecurityArchive,
} from "@statewalker/system.security";
import { describe, expect, it } from "vitest";
import {
  createFragmentManager,
  type FragmentCatalog,
  fragmentsCommands,
  PROPOSE_INSTALL_COMMAND,
  SYSTEM_FRAGMENTS_ID,
  systemFragmentsArchive,
} from "../src/index.js";

const SCHEMA = "https://example.org/schemas/fragment.v1.schema.json";
const ASPECT_SCHEMA = "https://example.org/schemas/fragment-aspect.v1.schema.json";
const PLANNER = "org.example.planner";

const planner: FragmentFiles = {
  "fragment.jsonc": JSON.stringify({
    $schema: SCHEMA,
    id: PLANNER,
    version: "1.0.0",
    engines: { platform: "^1.0.0" },
    aspects: { agent: {} },
  }),
  "fragment.agent.jsonc": JSON.stringify({
    $schema: ASPECT_SCHEMA,
    extensions: [{ point: "agent-plugins", data: { name: "planner" } }],
  }),
};

const catalog: FragmentCatalog = {
  async load(id) {
    return id === PLANNER ? { files: planner, source: `catalog:${id}` } : undefined;
  },
  list: async () => [PLANNER],
};

const agentsArchive: FragmentFiles = {
  "fragment.jsonc": JSON.stringify({
    $schema: SCHEMA,
    id: "system.agents",
    version: "0.1.0",
    engines: { platform: "*" },
    aspects: { client: {} },
  }),
  "fragment.client.jsonc": JSON.stringify({ $schema: ASPECT_SCHEMA }),
};

/** The kernel with system.commands, system.security (attended) and system.fragments. */
async function platform() {
  const slots = new Slots();
  const security = createSystemSecurity({ slots, attended: true });
  const commands = createSystemCommands({ gate: security.gate });
  const platformInfo = { version: "1.0.0", bindings: [] };
  const opened: string[] = [];
  let manager: ReturnType<typeof createFragmentManager> | undefined;
  const kernel = createKernel({
    platform: platformInfo,
    slots,
    core: [systemCommandsArchive, systemSecurityArchive, systemFragmentsArchive, agentsArchive],
    resolvers: {
      module: (ref, { contributor }) =>
        contributor.id === SYSTEM_FRAGMENTS_ID && manager
          ? (fragmentsCommands(manager, { open: () => opened.push("fragments") }) as never)[
              ref.export ?? "default"
            ]
          : undefined,
    },
    activators: {
      client: (f, context) =>
        f.id === SYSTEM_COMMANDS_ID
          ? commands.activate(context)
          : f.id === SYSTEM_SECURITY_ID
            ? security.activate(context)
            : undefined,
    },
  });
  manager = createFragmentManager({ kernel, platform: platformInfo, catalog });
  await kernel.start();
  await kernel.activate("client");
  const agent = security.issue(
    { kind: "agent", id: "session-1" },
    { permissions: [`tools.use:${PROPOSE_INSTALL_COMMAND}`] },
  );
  return { kernel, slots, security, bus: commands.bus, manager, agent, opened };
}

/** Wait until `check` holds (polled), or fail after a while. */
async function until(check: () => boolean, what = "the condition"): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}
const installed = (kernel: { slots: Slots }) =>
  kernel.slots.getSnapshot(enabledFragmentsSlot).has(PLANNER);

describe("propose-install", () => {
  it("is an agent tool that always asks", async () => {
    const { bus } = await platform();
    expect(bus.get(PROPOSE_INSTALL_COMMAND)?.exposures).toEqual({
      agent: { action: "admin", ask: "always" },
    });
  });

  it("asks the user though the policy allows everything, then opens the consent screen", async () => {
    const { bus, security, slots, manager, agent, kernel, opened } = await platform();
    security.setPolicy({ actions: { read: "allow", write: "allow", admin: "allow" } });
    const call = bus.call<{ outcome: string }>(
      PROPOSE_INSTALL_COMMAND,
      { id: PLANNER, reason: "to plan your day" },
      { caller: { capability: agent } },
    );
    await until(() => slots.getSnapshot(approvalsSlot).size > 0, "the approval");
    const [approval] = slots.getSnapshot(approvalsSlot).values();
    expect(approval).toMatchObject({ command: PROPOSE_INSTALL_COMMAND, action: "admin" });
    expect(manager.proposals()).toEqual([]);

    security.answer(approval?.id as string, "allow");
    await until(() => manager.proposals().length > 0, "the proposal");
    // Allowed: the proposal is a consent summary in the manager view, opened for the user.
    const [proposal] = manager.proposals();
    expect(proposal).toMatchObject({
      fragment: PLANNER,
      reason: "to plan your day",
      summary: { id: PLANNER, installable: true, source: `catalog:${PLANNER}` },
    });
    expect(proposal?.summary.agentPlugins).toEqual([{ name: "planner" }]);
    expect(opened).toEqual(["fragments"]);
    expect(installed(kernel)).toBe(false);

    // The user's consent installs it.
    await manager.acceptProposal(proposal?.id as number);
    await expect(call).resolves.toEqual({ outcome: "installed" });
    expect(installed(kernel)).toBe(true);
    expect(manager.proposals()).toEqual([]);
  });

  it("installs nothing when the user declines the consent screen", async () => {
    const { bus, security, slots, manager, agent, kernel } = await platform();
    const call = bus.call<{ outcome: string }>(
      PROPOSE_INSTALL_COMMAND,
      { id: PLANNER },
      { caller: { capability: agent } },
    );
    await until(() => slots.getSnapshot(approvalsSlot).size > 0, "the approval");
    security.answer([...slots.getSnapshot(approvalsSlot).keys()][0] as string, "allow");
    await until(() => manager.proposals().length > 0, "the proposal");
    manager.declineProposal(manager.proposals()[0]?.id as number);
    await expect(call).resolves.toEqual({ outcome: "declined" });
    expect(installed(kernel)).toBe(false);
  });

  it("is refused when the user denies the approval: no consent screen, nothing installed", async () => {
    const { bus, security, slots, manager, agent, kernel } = await platform();
    const call = bus.call(
      PROPOSE_INSTALL_COMMAND,
      { id: PLANNER },
      { caller: { capability: agent } },
    );
    await until(() => slots.getSnapshot(approvalsSlot).size > 0, "the approval");
    security.answer([...slots.getSnapshot(approvalsSlot).keys()][0] as string, "deny");
    await expect(call).rejects.toMatchObject({ kind: "forbidden" });
    expect(manager.proposals()).toEqual([]);
    expect(installed(kernel)).toBe(false);
  });

  it("answers unavailable for a fragment the app does not offer, installed for one already there", async () => {
    const { manager, kernel } = await platform();
    await expect(manager.propose("org.example.unknown")).resolves.toBe("unavailable");
    for (const f of await kernel.install([planner])) await kernel.enable(f.id);
    await expect(manager.propose(PLANNER)).resolves.toBe("installed");
    expect(manager.proposals()).toEqual([]);
  });

  it("tells observers when a proposal comes and goes", async () => {
    const { manager } = await platform();
    let changes = 0;
    manager.observe(() => changes++);
    const before = changes;
    const outcome = manager.propose(PLANNER);
    await until(() => manager.proposals().length > 0, "the proposal");
    expect(changes).toBe(before + 1);
    manager.declineProposal(manager.proposals()[0]?.id as number);
    await expect(outcome).resolves.toBe("declined");
    expect(changes).toBe(before + 2);
  });
});

describe("the platform's optional fragments", () => {
  it("lists system.agents, the one core fragment the user may disable, and toggles it", async () => {
    const { manager, kernel } = await platform();
    expect(manager.optional()).toEqual([
      expect.objectContaining({ id: "system.agents", enabled: true }),
    ]);
    await manager.disable("system.agents");
    expect(kernel.slots.getSnapshot(enabledFragmentsSlot).has("system.agents")).toBe(false);
    expect(manager.optional()).toEqual([
      expect.objectContaining({ id: "system.agents", enabled: false, state: "disabled" }),
    ]);
    await manager.enable("system.agents");
    expect(kernel.slots.getSnapshot(enabledFragmentsSlot).has("system.agents")).toBe(true);
    await expect(manager.remove("system.agents")).rejects.toThrow(/core fragment/);
    expect(manager.list().map((f) => f.id)).toEqual([]);
  });
});
