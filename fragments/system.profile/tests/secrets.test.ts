// Seam 1 (statewalker-root#265): fragments declare their secrets on system.profile's `secrets`
// point, through the real kernel. Each fragment's secrets live in its own namespace in the vault;
// a fragment's scope sets and clears only the names it declares, and the host reads a fragment's
// values, as env bindings, only for that fragment.
import { createKernel, extensionRefusalsSlot, type Kernel } from "@statewalker/kernel.core";
import { describe, expect, it } from "vitest";
import {
  createMemoryStorage,
  createSystemProfile,
  SecretsError,
  SYSTEM_PROFILE_ID,
  systemProfileArchive,
  VaultLockedError,
} from "../src/index.js";

const SCHEMA = "https://example.org/schemas/fragment.v1.schema.json";
const ASPECT_SCHEMA = "https://example.org/schemas/fragment-aspect.v1.schema.json";
const MAIL = "org.example.mail";
const NOTES = "org.example.notes";

/** A client-only fragment declaring these secrets. */
function fragment(id: string, ...secrets: unknown[]): Record<string, string> {
  return {
    "fragment.jsonc": JSON.stringify({
      $schema: SCHEMA,
      id,
      version: "1.0.0",
      engines: { platform: "^1.0.0" },
      aspects: { client: {} },
    }),
    "fragment.client.jsonc": JSON.stringify({
      $schema: ASPECT_SCHEMA,
      extensions: secrets.map((data) => ({ point: "secrets", data })),
    }),
  };
}

/** The kernel with system.profile, these fragments installed, enabled and active; vault unlocked. */
async function platform(archives: Record<string, string>[], { unlock = true } = {}) {
  const profile = createSystemProfile({
    storage: createMemoryStorage(),
    prefix: "app:",
    vault: { iterations: 1000 },
  });
  await profile.vault.load();
  if (unlock) await profile.vault.create("a long password");
  const kernel: Kernel = createKernel({
    platform: { version: "1.0.0", bindings: [] },
    core: [systemProfileArchive],
    profile: profile.store,
    removeData: (f) => profile.secrets.removeData(f.id),
    activators: {
      client: (f, context) => (f.id === SYSTEM_PROFILE_ID ? profile.activate(context) : undefined),
    },
  });
  await kernel.start();
  for (const f of await kernel.install(archives)) await kernel.enable(f.id);
  await kernel.activate("client");
  const refused = () => [...kernel.slots.getSnapshot(extensionRefusalsSlot("client")).values()];
  return { kernel, profile, secrets: profile.secrets, vault: profile.vault, refused };
}

const signingKey = { name: "SIGNING_KEY", title: "Signing key", description: "Signs exports." };

describe("the secrets point", () => {
  it("lists each resolved fragment's declared secrets, whether each is set", async () => {
    const { secrets } = await platform([
      fragment(MAIL, { name: "API_KEY", title: "API key" }, { name: "SMTP_PASSWORD" }),
      fragment(NOTES, signingKey),
    ]);
    await secrets.settled();
    expect(secrets.state()).toEqual({
      status: "unlocked",
      fragments: [
        {
          fragment: MAIL,
          secrets: [
            { name: "API_KEY", title: "API key", set: false },
            { name: "SMTP_PASSWORD", title: "SMTP_PASSWORD", set: false },
          ],
        },
        { fragment: NOTES, secrets: [{ ...signingKey, set: false }] },
      ],
    });
  });

  it("refuses a name that is not an env binding name", async () => {
    const { secrets, refused } = await platform([
      fragment(MAIL, { name: "api-key" }, { name: "1KEY" }, { name: "OK_KEY" }),
    ]);
    expect(secrets.declared().map((d) => d.secrets.map((s) => s.name))).toEqual([["OK_KEY"]]);
    expect(refused().length).toBe(2);
  });

  it("drops a fragment's secrets once it is disabled, and brings them back on enable", async () => {
    const { kernel, secrets } = await platform([fragment(MAIL, { name: "API_KEY" })]);
    await kernel.disable(MAIL);
    expect(secrets.declared()).toEqual([]);
    await kernel.enable(MAIL);
    expect(secrets.declared().map((d) => d.fragment)).toEqual([MAIL]);
  });
});

describe("a fragment's secrets", () => {
  it("are set and cleared by name, kept in the vault under the fragment's namespace", async () => {
    const { secrets, vault } = await platform([fragment(MAIL, { name: "API_KEY" })]);
    const mail = secrets.of(MAIL);
    await mail.put("API_KEY", "a-test-value");
    expect(await vault.secrets(MAIL).get("API_KEY")).toBe("a-test-value");
    await secrets.settled();
    expect(secrets.state().fragments[0]?.secrets[0]?.set).toBe(true);
    await mail.delete("API_KEY");
    expect(await vault.secrets(MAIL).get("API_KEY")).toBeUndefined();
    await secrets.settled();
    expect(secrets.state().fragments[0]?.secrets[0]?.set).toBe(false);
  });

  it("cannot reach another fragment's secret, nor a name it does not declare", async () => {
    const { secrets, vault } = await platform([
      fragment(MAIL, { name: "API_KEY" }),
      fragment(NOTES, signingKey),
    ]);
    await secrets.of(NOTES).put("SIGNING_KEY", "notes-key");
    // The same name in another namespace is another secret.
    await expect(secrets.of(MAIL).put("SIGNING_KEY", "x")).rejects.toThrow(SecretsError);
    await expect(secrets.of(MAIL).delete("SIGNING_KEY")).rejects.toThrow(SecretsError);
    expect(await vault.secrets(NOTES).get("SIGNING_KEY")).toBe("notes-key");
    expect(await vault.secrets(MAIL).get("SIGNING_KEY")).toBeUndefined();
    // A fragment that declares none (or is not resolved) has no scope to use.
    await expect(secrets.of("org.example.none").put("API_KEY", "x")).rejects.toThrow(SecretsError);
    // The scope gives no way to read a value back.
    expect("get" in secrets.of(MAIL)).toBe(false);
  });

  it("need the vault unlocked", async () => {
    const { secrets, vault } = await platform([fragment(MAIL, { name: "API_KEY" })]);
    vault.lock();
    await expect(secrets.of(MAIL).put("API_KEY", "x")).rejects.toThrow(VaultLockedError);
    await secrets.settled();
    expect(secrets.state()).toEqual({
      status: "locked",
      fragments: [{ fragment: MAIL, secrets: [{ name: "API_KEY", title: "API_KEY" }] }],
    });
  });
});

describe("the host's bindings", () => {
  it("are a fragment's own set secrets, by name, and none of another fragment's", async () => {
    const { secrets, vault } = await platform([
      fragment(MAIL, { name: "API_KEY" }, { name: "SMTP_PASSWORD" }),
      fragment(NOTES, signingKey),
    ]);
    await secrets.of(MAIL).put("API_KEY", "mail-key");
    await secrets.of(NOTES).put("SIGNING_KEY", "notes-key");
    // A value left in the namespace that the fragment no longer declares is not bound.
    await vault.secrets(MAIL).put("OLD_KEY", "old");
    expect(await secrets.bindings(MAIL)).toEqual({ API_KEY: "mail-key" });
    expect(await secrets.bindings(NOTES)).toEqual({ SIGNING_KEY: "notes-key" });
    expect(await secrets.bindings("org.example.none")).toEqual({});
  });

  it("are empty while the vault is locked", async () => {
    const { secrets, vault } = await platform([fragment(MAIL, { name: "API_KEY" })]);
    await secrets.of(MAIL).put("API_KEY", "mail-key");
    vault.lock();
    expect(await secrets.bindings(MAIL)).toEqual({});
  });

  it("change observers are told when a fragment's bindings may have changed", async () => {
    const { secrets, vault } = await platform([fragment(MAIL, { name: "API_KEY" })]);
    await secrets.settled();
    const seen: number[] = [];
    const stop = secrets.observe(() => seen.push(seen.length));
    const before = seen.length;
    await secrets.of(MAIL).put("API_KEY", "mail-key");
    await secrets.settled();
    vault.lock();
    await secrets.settled();
    stop();
    expect(seen.length).toBeGreaterThanOrEqual(before + 2);
  });
});

describe("removal", () => {
  it("keeps a fragment's secrets on a plain removal and deletes them with its data", async () => {
    const { kernel, secrets, vault } = await platform([fragment(MAIL, { name: "API_KEY" })]);
    await secrets.of(MAIL).put("API_KEY", "mail-key");
    await kernel.remove(MAIL);
    expect(await vault.secrets(MAIL).names()).toEqual(["API_KEY"]);
    for (const f of await kernel.install([fragment(MAIL, { name: "API_KEY" })]))
      await kernel.enable(f.id);
    await kernel.remove(MAIL, { withData: true });
    expect(await vault.secrets(MAIL).names()).toEqual([]);
  });
});
