// The server half of the notes-export fragment (statewalker/statewalker-root#261): its fragment DO
// keeps every export of the notes in SQLite.
//
//   GET  /exports                  → 200 { version, exports: [{ id, count, text, at, version }] },
//                                    oldest first; `version`: the fragment's version this server
//                                    half runs, and the one each export was made by
//   POST /exports { notes, call? } → 201 { id, count, text, at, version, signature? }  (notes: [{ text }]);
//                                    with `call` (a task's callId) an export already made for it is
//                                    answered again (200), not made twice: a task runs at least once
//
// `signature`: with the user's signing key (the secret EXPORT_SIGNING_KEY, entered in the settings
// and given to this server half as an env binding, statewalker/statewalker-root#265), the export's
// text signed with HMAC-SHA-256, in hex. The key itself never leaves the server half.
//
// The fragment hosts route `/fragments/org.statewalker.notes-export/<path>` to the object at
// `idFromName("org.statewalker.notes-export")`; the Worker's own fetch does the same under
// `wrangler dev`.
//
// Every version of notes-export (statewalker/statewalker-root#262: `upgrades/` beside this folder)
// runs this code. Its `wrangler.jsonc` says which: `FRAGMENT_VERSION`, and the class its `FRAGMENT`
// binding names, as its migrations leave it (ExportsFragment, renamed ExportsArchive by v2, deleted
// with its exports by v3, which creates ExportsLedger). The three names are this one class.
import { DurableObject } from "cloudflare:workers";

const ID = "org.statewalker.notes-export";
const PREFIX = `/fragments/${ID}`;
/** The most notes one export takes, and the longest text it keeps. */
const MAX_NOTES = 1_000;
const MAX_TEXT = 1_000_000;
/** The signature of `text` with `key`: HMAC-SHA-256, in hex. */
async function sign(key, text) {
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, encoder.encode(text)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The export as answered: signed when the server half has the user's signing key. */
async function answer(env, row, status) {
  const key = env.EXPORT_SIGNING_KEY;
  return json(
    typeof key === "string" && key ? { ...row, signature: await sign(key, row.text) } : row,
    status,
  );
}

/** A call id: what the queue gives a task (an id), at most 128 characters. */
const CALL = /^[A-Za-z0-9._:-]{1,128}$/;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

export class ExportsFragment extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS exports (id INTEGER PRIMARY KEY AUTOINCREMENT, count INTEGER NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)",
    );
    // `call` (a task's id) came after the first version: a table made before gets the column,
    // its exports kept (null), so an older DO's exports go on working. Rollback: an older version
    // ignores the column.
    const columns = ctx.storage.sql.exec("PRAGMA table_info(exports)").toArray();
    if (!columns.some((c) => c.name === "call"))
      ctx.storage.sql.exec("ALTER TABLE exports ADD COLUMN call TEXT");
    ctx.storage.sql.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS exports_call ON exports (call) WHERE call IS NOT NULL",
    );
    // The version an export was made by came with 0.2.0 the same way: null for earlier ones.
    if (!columns.some((c) => c.name === "version"))
      ctx.storage.sql.exec("ALTER TABLE exports ADD COLUMN version TEXT");
    this.version = String(env.FRAGMENT_VERSION ?? "0.1.0");
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/exports") return json({ error: "not found" }, 404);
    if (request.method === "GET") {
      const exports = this.ctx.storage.sql
        .exec("SELECT id, count, text, at, version FROM exports ORDER BY id")
        .toArray();
      return json({ version: this.version, exports });
    }
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    let notes;
    let call;
    try {
      ({ notes, call } = await request.json());
    } catch {
      return json({ error: "the body is not JSON" }, 400);
    }
    if (call !== undefined && (typeof call !== "string" || !CALL.test(call)))
      return json({ error: "call must be a task's call id" }, 400);
    if (call !== undefined) {
      const [made] = this.ctx.storage.sql
        .exec("SELECT id, count, text, at, version FROM exports WHERE call = ?", call)
        .toArray();
      if (made) return answer(this.env, made);
    }
    if (
      !Array.isArray(notes) ||
      notes.length > MAX_NOTES ||
      !notes.every((n) => n && typeof n.text === "string")
    )
      return json({ error: `notes must be at most ${MAX_NOTES} objects with a text` }, 400);
    // The export: the notes as a Markdown list.
    const text = notes.map((n) => `- ${n.text.replaceAll("\n", " ")}`).join("\n");
    if (text.length > MAX_TEXT) return json({ error: "the export is too long" }, 400);
    const at = Date.now();
    const [row] = this.ctx.storage.sql
      .exec(
        "INSERT INTO exports (count, text, at, call, version) VALUES (?, ?, ?, ?, ?) RETURNING id",
        notes.length,
        text,
        at,
        call ?? null,
        this.version,
      )
      .toArray();
    return answer(
      this.env,
      { id: row.id, count: notes.length, text, at, version: this.version },
      201,
    );
  }
}

/** The names later versions give the class (their migrations: v2 renames it, v3 creates the last). */
export { ExportsFragment as ExportsArchive, ExportsFragment as ExportsLedger };

/**
 * Under `wrangler dev` behind the app's launch server (apps/notes/scripts/launch.mjs), a request
 * is taken only as it forwarded it: with the launch's secret (`LAUNCH_SECRET`), so a page that
 * finds this Worker's own port reaches no DO. Deployed, the variable is unset and nothing is
 * checked here (statewalker/statewalker-kernel#78).
 */
function fromLaunch(request, env) {
  const secret = env.LAUNCH_SECRET;
  return !secret || request.headers.get("x-launch-secret") === secret;
}

export default {
  /** `/fragments/org.statewalker.notes-export/<path>` → the fragment DO at `/<path>` (wrangler dev). */
  async fetch(request, env) {
    if (!fromLaunch(request, env))
      return json({ error: "this Worker answers only its launch server" }, 403);
    const url = new URL(request.url);
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`))
      return json({ error: "not found" }, 404);
    const forwarded = new URL(url.pathname.slice(PREFIX.length) || "/", url);
    forwarded.search = url.search;
    const inner = new Request(forwarded, request);
    inner.headers.delete("x-launch-secret");
    return env.FRAGMENT.getByName(ID).fetch(inner);
  },
};
