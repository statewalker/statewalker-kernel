// `mayCall(capability, entry)`: whether a call would pass the gate's checks short of asking the
// user, for the lists a principal sees (the fragment index, MCP `tools/list`). It never asks.
import { Biscuit } from "@statewalker/webrun-biscuit";
import { describe, expect, it } from "vitest";
import { command, fragment, platform } from "./helpers.js";

const NOTES = "org.example.notes";
const notes = () =>
  fragment(NOTES, [
    command("list-notes", undefined, { http: { path: "/notes/list" } }),
    command("count-notes", undefined, { mcp: {} }),
    command("add-note", undefined),
    command("read-note", "read"),
  ]);
const peer = { kind: "peer", id: "peer-1" } as const;
const entry = (bus: { get(id: string): unknown }, id: string) =>
  bus.get(`${NOTES}/${id}`) as Parameters<
    Awaited<ReturnType<typeof platform>>["security"]["mayCall"]
  >[1];

describe("mayCall", () => {
  it("is true for a granted command exposed to the principal's kind, whatever the policy asks", async () => {
    const { bus, security } = await platform([notes()]);
    const capability = security.issue(peer, {
      permissions: [`tools.use:${NOTES}/list-notes`, `tools.use:${NOTES}/count-notes`],
    });
    expect(security.mayCall(capability, entry(bus, "list-notes"))).toBe(true);
    expect(security.mayCall(capability, entry(bus, "count-notes"))).toBe(true);
    expect(security.approvals()).toEqual([]);
  });

  it("is false for a command not granted, or not exposed to the principal's kind", async () => {
    const { bus, security } = await platform([notes()]);
    const capability = security.issue(peer, {
      permissions: [`tools.use:${NOTES}/list-notes`, `tools.use:${NOTES}/add-note`],
    });
    expect(security.mayCall(capability, entry(bus, "count-notes"))).toBe(false);
    expect(security.mayCall(capability, entry(bus, "add-note"))).toBe(false);
  });

  it("is false for a command the policy blocks", async () => {
    const { bus, security } = await platform([notes()]);
    security.setPolicy({ tools: { [`${NOTES}/list-notes`]: "block" } });
    const capability = security.issue(peer, { permissions: [`tools.use:${NOTES}/list-notes`] });
    expect(security.mayCall(capability, entry(bus, "list-notes"))).toBe(false);
  });

  it("is false for a revoked, forged or narrowed-away capability", async () => {
    const { bus, security } = await platform([notes()]);
    const grant = {
      permissions: [`tools.use:${NOTES}/list-notes`, `tools.use:${NOTES}/count-notes`],
    };
    const revoked = security.issue(peer, grant);
    security.revoke(revoked);
    expect(security.mayCall(revoked, entry(bus, "list-notes"))).toBe(false);
    expect(security.mayCall("not a token", entry(bus, "list-notes"))).toBe(false);
    const narrowed = Biscuit.fromBase64(security.issue(peer, grant))
      .attenuate(`check if command("${NOTES}/count-notes");`)
      .toBase64();
    expect(security.mayCall(narrowed, entry(bus, "list-notes"))).toBe(false);
    expect(security.mayCall(narrowed, entry(bus, "count-notes"))).toBe(true);
  });

  it("is false while system.security is inactive", async () => {
    const { bus, kernel, security } = await platform([notes()]);
    const capability = security.issue(peer, { permissions: [`tools.use:${NOTES}/list-notes`] });
    const listNotes = entry(bus, "list-notes");
    await kernel.deactivate("client", "system.security");
    expect(security.mayCall(capability, listNotes)).toBe(false);
  });
});
