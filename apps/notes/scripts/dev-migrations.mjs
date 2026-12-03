// The Durable Object class migrations of a server half, as the wrangler and celld launches apply
// them (statewalker/statewalker-root#543), where the runtime does not:
//
//   wrangler  `wrangler dev` (workerd) ignores `migrations` and keeps each class's storage under its
//             name (`<persist>/v3/do/<script>-<class>/<object id>.sqlite`), each object's id derived
//             from that name. The launch applies them to that state before the version starts: a
//             renamed class's objects move to the new name, re-keyed, and a deleted class's are
//             deleted. It re-keys the objects whose names it knows (the fragment DO at
//             idFromName(<fragment id>)), and refuses a rename that would lose others.
//   celld     celld 0.6.3 applies `new_sqlite_classes` only: `celld dev` refuses to start a project
//             whose migrations rename, delete or transfer classes (statewalker/cellb.dev#182). The
//             launch refuses a version bringing such a migration, and the page says so before.
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The migration keys each launch's runtime applies; undefined: all of them. */
export const RUNTIME_MIGRATIONS = {
  wrangler: undefined,
  celld: ["new_sqlite_classes"],
};

/**
 * Each migration using a key `allowed` lacks, as `<tag> (<key>, …)`. `allowed` undefined: none.
 * The page says the same (src/main.tsx, `upgradeRefusal`).
 * @param {readonly Record<string, unknown>[]} migrations
 * @param {readonly string[] | undefined} allowed
 */
export function unsupportedMigrations(migrations, allowed) {
  if (!allowed) return [];
  const refused = [];
  for (const migration of migrations) {
    const keys = Object.keys(migration).filter(
      (key) =>
        key !== "tag" &&
        Array.isArray(migration[key]) &&
        migration[key].length > 0 &&
        !allowed.includes(key),
    );
    if (keys.length) refused.push(`${migration.tag} (${keys.join(", ")})`);
  }
  return refused;
}

/**
 * The id workerd gives `idFromName(name)` in the namespace `uniqueKey` (`<script>-<class>` under
 * wrangler dev), in hex: 16 bytes of HMAC-SHA-256 of the name, keyed by the namespace's SHA-256,
 * then 16 bytes of the same HMAC of those.
 */
export function workerdObjectId(uniqueKey, name) {
  const key = createHash("sha256").update(uniqueKey).digest();
  const head = createHmac("sha256", key).update(name).digest().subarray(0, 16);
  const mac = createHmac("sha256", key).update(head).digest().subarray(0, 16);
  return Buffer.concat([head, mac]).toString("hex");
}

const OBJECT = /^([0-9a-f]{64})\.sqlite$/;
const SQLITE_FILES = ["", "-wal", "-shm"];

/** The objects of a class's storage folder: their ids. */
function objectsIn(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((file) => OBJECT.exec(file)?.[1])
    .filter((id) => id !== undefined);
}

/**
 * What applying `migrations` does to wrangler dev's state of one server half (`doDir`:
 * `<persist>/v3/do`), checked before anything changes: `refusal` says why it cannot, else `apply()`
 * does it. `names`: the object names the launch knows (the fragment DO's), the only objects a
 * rename can carry over, since an id derives from the class's name.
 * @param {{ doDir: string; script: string; names: readonly string[]; migrations: readonly any[] }} options
 */
export function planWranglerMigrations({ doDir, script, names, migrations }) {
  const dirOf = (className) => join(doDir, `${script}-${className}`);
  /** The objects each class holds, as the migrations before leave them. */
  const held = new Map();
  const objects = (className) => {
    if (!held.has(className)) held.set(className, objectsIn(dirOf(className)));
    return held.get(className);
  };
  const steps = [];
  let refusal;
  plan: for (const migration of migrations) {
    for (const { from, to } of migration.renamed_classes ?? []) {
      const moving = objects(from);
      if (objects(to).length) {
        refusal = `${migration.tag} renames ${from} to ${to}, which holds objects already`;
        break plan;
      }
      const rekeyed = new Map(
        names.map((n) => [
          workerdObjectId(`${script}-${from}`, n),
          workerdObjectId(`${script}-${to}`, n),
        ]),
      );
      const others = moving.filter((id) => !rekeyed.has(id));
      if (others.length) {
        refusal = `${migration.tag} renames ${from} to ${to}, but wrangler dev keys an object by its class's name, and ${from} holds ${others.length} object${others.length === 1 ? "" : "s"} other than idFromName(${names.join(", ")}), which this launch cannot carry over`;
        break plan;
      }
      steps.push({ kind: "rename", from, to, ids: moving.map((id) => [id, rekeyed.get(id)]) });
      held.set(
        to,
        moving.map((id) => rekeyed.get(id)),
      );
      held.set(from, []);
    }
    for (const className of migration.deleted_classes ?? []) {
      steps.push({ kind: "delete", className });
      held.set(className, []);
    }
  }
  return {
    refusal,
    apply() {
      if (refusal) throw new Error(refusal);
      for (const step of steps) {
        if (step.kind === "delete") {
          rmSync(dirOf(step.className), { recursive: true, force: true });
          continue;
        }
        const source = dirOf(step.from);
        if (!existsSync(source)) continue;
        const target = dirOf(step.to);
        // An empty folder of the new name (a run of it before any object) gives way.
        rmSync(target, { recursive: true, force: true });
        mkdirSync(target, { recursive: true });
        for (const [from, to] of step.ids)
          for (const suffix of SQLITE_FILES)
            if (existsSync(join(source, `${from}.sqlite${suffix}`)))
              renameSync(
                join(source, `${from}.sqlite${suffix}`),
                join(target, `${to}.sqlite${suffix}`),
              );
        // The namespace's alarms, keyed by object id.
        if (existsSync(join(source, "metadata.sqlite"))) {
          for (const suffix of SQLITE_FILES)
            if (existsSync(join(source, `metadata.sqlite${suffix}`)))
              renameSync(
                join(source, `metadata.sqlite${suffix}`),
                join(target, `metadata.sqlite${suffix}`),
              );
          rekeyAlarms(join(target, "metadata.sqlite"), step.ids);
        }
        rmSync(source, { recursive: true, force: true });
      }
    },
  };
}

/** The alarms of re-keyed objects, under their new ids. */
function rekeyAlarms(file, ids) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_cf_ALARM'")
      .get();
    if (!table) return;
    const update = db.prepare("UPDATE _cf_ALARM SET actor_id = ? WHERE actor_id = ?");
    for (const [from, to] of ids) update.run(to, from);
  } finally {
    db.close();
  }
}
