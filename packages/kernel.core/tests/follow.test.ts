// Two kernels sharing one profile and its archive store, as two tabs of an app share their origin's
// localStorage (statewalker/statewalker-platform#131): an upgrade or a rollback in one changes the
// record the other reads, and `follow` brings the other to it without running the work again.
import { Slots } from "@statewalker/shared-slots";
import { describe, expect, it } from "vitest";
import {
  activeFragmentsSlot,
  appliedMigrationsKey,
  archiveHash,
  createKernel,
  createMemoryProfile,
  createProfileArchiveStore,
  FragmentLifecycleError,
  failedFragmentsSlot,
  fragmentRecordKey,
  installedFragmentsSlot,
  type KernelOptions,
  profileArchiveKey,
} from "../src/index.js";
import { archive, fragment } from "./helpers.js";

const A = "org.example.a";

/** An archive of a with a server half whose wrangler.jsonc declares `migrations`. */
function serverArchive(version: string, migrations: Record<string, unknown>[] = [V1]) {
  return archive(fragment(A, { version, aspects: { server: {}, client: {} } }), {
    "wrangler.jsonc": `// wrangler\n${JSON.stringify({ name: "org-example-a", migrations }, null, 2)}\n`,
  });
}

const V1 = { tag: "v1", new_sqlite_classes: ["Notes"] };
const V2 = { tag: "v2", renamed_classes: [{ from: "Notes", to: "Pages" }] };

/** Two tabs: kernels on one profile, each logging its activations and migrations. */
async function twoTabs(
  options: Partial<KernelOptions> = {},
  /** Tab b's own options, over `options`. */
  bOptions: Partial<KernelOptions> = {},
) {
  const profile = createMemoryProfile();
  const archives = createProfileArchiveStore(profile);
  const tab = (name: string, own: Partial<KernelOptions> = {}) => {
    const log: string[] = [];
    const changed: string[] = [];
    const slots = new Slots();
    const kernel = createKernel({
      platform: { version: "1.0.0", bindings: [] },
      slots,
      profile,
      archives,
      activators: {
        client: (f) => {
          log.push(`activate ${f.manifest.version}`);
          return () => {
            log.push(`cleanup ${f.manifest.version}`);
          };
        },
      },
      migrate: (f, migration) => {
        log.push(`migrate ${migration.tag} on ${f.manifest.version}`);
      },
      onArchiveChange: (id) => {
        changed.push(id);
      },
      ...options,
      ...own,
    });
    return { name, kernel, slots, log, changed };
  };
  const a = tab("a");
  const b = tab("b", bOptions);
  const v1 = serverArchive("1.0.0");
  for (const t of [a, b]) {
    await t.kernel.install([v1]);
    await t.kernel.enable(A);
    await t.kernel.activate("client");
    t.log.length = 0;
  }
  return { profile, archives, a, b, v1 };
}

const version = (t: { slots: Slots }) => t.slots.get(installedFragmentsSlot, A)?.manifest.version;

describe("follow", () => {
  it("brings a tab to the archive another tab upgraded to: deactivate, swap, activate", async () => {
    const { profile, a, b } = await twoTabs();
    const v2 = serverArchive("1.1.0");
    await a.kernel.upgrade(A, v2);
    const record = await profile.get(fragmentRecordKey(A));

    const followed = await b.kernel.follow(A);
    expect(followed?.manifest.version).toBe("1.1.0");
    expect(version(b)).toBe("1.1.0");
    expect(b.slots.get(installedFragmentsSlot, A)?.archive).toBe(await archiveHash(v2));
    expect(b.slots.get(activeFragmentsSlot("client"), A)?.manifest.version).toBe("1.1.0");
    expect(b.log).toEqual(["cleanup 1.0.0", "activate 1.1.0"]);
    // The record is the other tab's, unchanged: its rollback stays offered from both tabs.
    expect(await profile.get(fragmentRecordKey(A))).toEqual(record);
    expect((await b.kernel.upgradeOf(A))?.from.version).toBe("1.0.0");
  });

  it("follows a rollback made in another tab, though from its own view it goes back", async () => {
    const { profile, a, b } = await twoTabs();
    const v2 = serverArchive("1.1.0");
    await a.kernel.upgrade(A, v2);
    await b.kernel.follow(A);
    await a.kernel.rollback(A);
    b.log.length = 0;

    await b.kernel.follow(A);
    expect(version(b)).toBe("1.0.0");
    expect(b.log).toEqual(["cleanup 1.1.0", "activate 1.0.0"]);
    expect(await b.kernel.upgradeOf(A)).toBeUndefined();
    expect(await profile.get(fragmentRecordKey(A))).toMatchObject({ version: "1.0.0" });
  });

  it("runs no migration again: the other tab ran and recorded them", async () => {
    const { profile, a, b } = await twoTabs();
    await a.kernel.upgrade(A, serverArchive("1.1.0", [V1, V2]));
    expect(a.log).toEqual(["cleanup 1.0.0", "migrate v2 on 1.1.0", "activate 1.1.0"]);

    await b.kernel.follow(A);
    expect(b.log).toEqual(["cleanup 1.0.0", "activate 1.1.0"]);
    expect(await profile.get(appliedMigrationsKey(A))).toEqual({ applied: ["v1", "v2"] });
  });

  it("is a no-op when the tab already runs the recorded archive", async () => {
    const { a, b } = await twoTabs();
    expect(await b.kernel.follow(A)).toBeUndefined();
    await a.kernel.upgrade(A, serverArchive("1.1.0"));
    await b.kernel.follow(A);
    b.log.length = 0;
    expect(await b.kernel.follow(A)).toBeUndefined();
    expect(b.log).toEqual([]);
  });

  it("is a no-op for a fragment not installed in this tab, or with no record", async () => {
    const { profile, b } = await twoTabs();
    expect(await b.kernel.follow("org.example.other")).toBeUndefined();
    await profile.delete(fragmentRecordKey(A));
    expect(await b.kernel.follow(A)).toBeUndefined();
    expect(version(b)).toBe("1.0.0");
  });

  it("refuses, changing nothing, when the recorded archive is not in the store", async () => {
    const { profile, a, b } = await twoTabs();
    const v2 = serverArchive("1.1.0");
    await a.kernel.upgrade(A, v2);
    await profile.delete(profileArchiveKey(await archiveHash(v2)));

    await expect(b.kernel.follow(A)).rejects.toThrow(FragmentLifecycleError);
    await expect(b.kernel.follow(A)).rejects.toThrow(/not in the store/);
    expect(version(b)).toBe("1.0.0");
    expect(b.log).toEqual([]);
  });

  it("leaves the fragment failed with the reason when its new archive does not activate", async () => {
    const errors: string[] = [];
    const { a, b } = await twoTabs(
      {},
      {
        activators: {
          client: (f) => {
            if (f.manifest.version === "1.1.0") throw new Error("its code did not load");
            return () => {};
          },
        },
        onError: (id, _aspect, error) => {
          errors.push(`${id}: ${(error as Error).message}`);
        },
      },
    );
    await a.kernel.upgrade(A, serverArchive("1.1.0"));
    await b.kernel.follow(A);
    expect(version(b)).toBe("1.1.0");
    expect(b.slots.get(failedFragmentsSlot("client"), A)?.error).toMatchObject({
      message: "its code did not load",
    });
    expect(errors).toEqual([`${A}: its code did not load`]);
  });
});

describe("onArchiveChange", () => {
  it("is called once an upgrade or a rollback has settled, its records written, not on follow", async () => {
    const { profile, a, b } = await twoTabs({
      migrate: () => {},
    });
    const seen: unknown[] = [];
    const watched = createKernel({
      platform: { version: "1.0.0", bindings: [] },
      profile,
      archives: createProfileArchiveStore(profile),
      migrate: () => {},
      onArchiveChange: async (id) => {
        // Settled: the record and the migrations it ran are written when it is called.
        seen.push(
          id,
          ((await profile.get(fragmentRecordKey(id))) as { version: string }).version,
          await profile.get(appliedMigrationsKey(id)),
        );
      },
    });
    await watched.install([serverArchive("1.0.0")]);
    await watched.enable(A);
    await watched.upgrade(A, serverArchive("1.1.0", [V1, V2]));
    expect(seen).toEqual([A, "1.1.0", { applied: ["v1", "v2"] }]);

    expect(a.changed).toEqual([]);
    await b.kernel.follow(A);
    expect(b.changed).toEqual([]);
  });

  it("is called after a rollback, and after an upgrade whose migration failed", async () => {
    const { a } = await twoTabs();
    await a.kernel.upgrade(A, serverArchive("1.1.0"));
    await a.kernel.rollback(A);
    expect(a.changed).toEqual([A, A]);

    const failing = await twoTabs({
      migrate: () => {
        throw new Error("the tag did not apply");
      },
    });
    await expect(failing.a.kernel.upgrade(A, serverArchive("1.1.0", [V1, V2]))).rejects.toThrow();
    // The record names the new archive: the other tabs follow it, as a reload would.
    expect(failing.a.changed).toEqual([A]);
  });

  it("is not called for an upgrade refused before anything changed", async () => {
    const { a } = await twoTabs();
    await expect(a.kernel.upgrade(A, serverArchive("0.9.0"))).rejects.toThrow();
    expect(a.changed).toEqual([]);
  });
});
