// The class migrations the wrangler and celld launches apply or refuse themselves
// (scripts/dev-migrations.mjs, statewalker/statewalker-root#543): wrangler dev keeps a Durable Object
// class's storage under its name and ignores `migrations`, so the launch carries a renamed class's
// objects over and deletes a deleted class's; celld refuses all but new SQLite classes.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  planWranglerMigrations,
  unsupportedMigrations,
  workerdObjectId,
} from "../scripts/dev-migrations.mjs";

const SCRIPT = "org-statewalker-notes-export";
const ID = "org.statewalker.notes-export";

describe("workerdObjectId", () => {
  it("is the id workerd gives idFromName(name) in a class's namespace", () => {
    // As wrangler dev 4 wrote it for the fragment DO of notes-export 0.1.0.
    expect(workerdObjectId(`${SCRIPT}-ExportsFragment`, ID)).toBe(
      "37a6a21cab720f45f1fe525fc63756a34322acc7aa8fba7ca920f20a68b24799",
    );
    expect(workerdObjectId(`${SCRIPT}-ExportsArchive`, ID)).toBe(
      "51eeeb9f8692ce5af122eb665b5683b972e006b4b032674a267c503d7628301d",
    );
  });
});

describe("unsupportedMigrations", () => {
  const migrations = [
    { tag: "v1", new_sqlite_classes: ["A"] },
    { tag: "v2", renamed_classes: [{ from: "A", to: "B" }] },
    { tag: "v3", deleted_classes: ["B"], new_sqlite_classes: ["C"] },
    { tag: "v4" },
  ];
  it("names each migration using a key the host does not apply", () => {
    expect(unsupportedMigrations(migrations, ["new_sqlite_classes"])).toEqual([
      "v2 (renamed_classes)",
      "v3 (deleted_classes)",
    ]);
    expect(unsupportedMigrations(migrations, undefined)).toEqual([]);
  });
});

describe("planWranglerMigrations", () => {
  let state: string;
  const classDir = (name: string) => join(state, `${SCRIPT}-${name}`);
  /** An object of class `name` at idFromName(objectName), with its WAL files, as wrangler dev leaves it. */
  function object(name: string, objectName: string, alarm = false) {
    mkdirSync(classDir(name), { recursive: true });
    const id = workerdObjectId(`${SCRIPT}-${name}`, objectName);
    for (const suffix of ["", "-wal", "-shm"])
      writeFileSync(join(classDir(name), `${id}.sqlite${suffix}`), `${objectName}${suffix}`);
    const db = new DatabaseSync(join(classDir(name), "metadata.sqlite"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS _cf_ALARM (actor_id TEXT PRIMARY KEY, scheduled_time INTEGER, actor_name TEXT) WITHOUT ROWID",
    );
    if (alarm) db.prepare("INSERT INTO _cf_ALARM VALUES (?, ?, ?)").run(id, 123, objectName);
    db.close();
    return id;
  }
  const files = (name: string) =>
    existsSync(classDir(name)) ? readdirSync(classDir(name)).sort() : [];

  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), "dev-migrations-"));
  });
  afterEach(() => rmSync(state, { recursive: true, force: true }));

  it("carries a renamed class's object over to the new name, its alarm too", () => {
    object("ExportsFragment", ID, true);
    const plan = planWranglerMigrations({
      doDir: state,
      script: SCRIPT,
      names: [ID],
      migrations: [
        { tag: "v2", renamed_classes: [{ from: "ExportsFragment", to: "ExportsArchive" }] },
      ],
    });
    expect(plan.refusal).toBeUndefined();
    plan.apply();
    const id = workerdObjectId(`${SCRIPT}-ExportsArchive`, ID);
    expect(files("ExportsFragment")).toEqual([]);
    expect(files("ExportsArchive")).toEqual(
      expect.arrayContaining([
        `${id}.sqlite`,
        `${id}.sqlite-wal`,
        `${id}.sqlite-shm`,
        "metadata.sqlite",
      ]),
    );
    const db = new DatabaseSync(join(classDir("ExportsArchive"), "metadata.sqlite"));
    expect(db.prepare("SELECT actor_id FROM _cf_ALARM").all()).toEqual([{ actor_id: id }]);
    db.close();
  });

  it("deletes a deleted class's objects, after the renames before it", () => {
    object("ExportsFragment", ID);
    const plan = planWranglerMigrations({
      doDir: state,
      script: SCRIPT,
      names: [ID],
      migrations: [
        { tag: "v2", renamed_classes: [{ from: "ExportsFragment", to: "ExportsArchive" }] },
        { tag: "v3", deleted_classes: ["ExportsArchive"], new_sqlite_classes: ["ExportsLedger"] },
      ],
    });
    plan.apply();
    expect(files("ExportsFragment")).toEqual([]);
    expect(files("ExportsArchive")).toEqual([]);
  });

  it("refuses a rename of a class holding objects it cannot name, changing nothing", () => {
    object("ExportsFragment", ID);
    object("ExportsFragment", "someone-else");
    const before = files("ExportsFragment");
    const plan = planWranglerMigrations({
      doDir: state,
      script: SCRIPT,
      names: [ID],
      migrations: [
        { tag: "v2", renamed_classes: [{ from: "ExportsFragment", to: "ExportsArchive" }] },
      ],
    });
    expect(plan.refusal).toMatch(/ExportsFragment holds 1 object other than idFromName/);
    expect(() => plan.apply()).toThrow();
    expect(files("ExportsFragment")).toEqual(before);
  });

  it("does nothing for a class with no objects yet", () => {
    const plan = planWranglerMigrations({
      doDir: state,
      script: SCRIPT,
      names: [ID],
      migrations: [
        { tag: "v2", renamed_classes: [{ from: "ExportsFragment", to: "ExportsArchive" }] },
      ],
    });
    expect(plan.refusal).toBeUndefined();
    plan.apply();
    expect(readdirSync(state)).toEqual([]);
  });
});
