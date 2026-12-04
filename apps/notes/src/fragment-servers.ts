// The server halves of the app's fragments in the browser (statewalker/statewalker-root#259): the
// launch configuration `browser` (launch.json) runs them on CellB in this origin. A ServiceWorker
// (`fragments-sw.js`, CellB's router) routes `/fragments/{id}/…` to a pool of shard workers shared by
// the tabs (`fragment-shard.js`), each holding every fragment's project, and each request reaches
// the fragment's DO at `idFromName(<id>)`.
//
// The pool follows the kernel: a fragment with a server aspect is loaded while the kernel has it
// resolved, kept known as disabled (the router answers 503, without waking a DO) while it is
// installed but not resolved, and dropped (404) once it is removed.
//
// Each server half gets its own secrets as env bindings (statewalker/statewalker-root#265): the
// values system.profile's vault holds for the names the fragment declares, as `vars` of its
// project. When they change (a value entered or cleared, the vault unlocked or locked) the server
// half is loaded again with them, its data kept.
//
// The pool runs the newest copy a tab added of each server half, so a tab never adds, or changes,
// one whose archive is not the one the profile records (statewalker/statewalker-platform#131): a
// tab whose kernel lags another tab's upgrade or rollback leaves the pool alone until its kernel
// has followed the record, which brings another pass.
import { createWebSocketClass } from "@statewalker/cellb";
import { serviceWorkerConnector } from "@statewalker/cellb/browser";
import { type FragmentTabs, joinFragmentShards } from "@statewalker/cellb/tabs";
import {
  type FragmentRecord,
  fragmentRecordKey,
  type InstalledFragment,
  installedFragmentsSlot,
  type Kernel,
  parseJsonc,
  resolvedFragmentsSlot,
} from "@statewalker/kernel.core";

declare global {
  interface Window {
    /** The launch configuration the page runs (launch.json). */
    launch: LaunchConfig;
    /** The server halves in this origin, once started (launch configuration `browser`). */
    fragmentServers?: FragmentServers;
  }
}

/** Where the app's fragments are served from, as launch.json says. */
export interface LaunchConfig {
  /**
   * Who serves `/fragments/{id}/…`: `browser` (CellB in this origin: a ServiceWorker and a pool of
   * shard workers), `server` (the server the page came from: CellB on Node, or `wrangler dev`
   * behind it), or `none` (no server halves).
   */
  readonly fragments: "browser" | "server" | "none";
  /** The pool's shard workers (browser), default 2. */
  readonly shards?: number;
  /** This origin's own peer id: `/peers/<peerId>/fragments/…` answers as `/fragments/…`. */
  readonly peerId?: string;
  /** The bindings the host offers fragments (`node`: `host-jobs`, statewalker-root#411). */
  readonly bindings?: readonly string[];
  /**
   * `server` only: the server runs the version of a server half an upgrade or a rollback swaps in
   * (`POST /_launch/fragments/<id>/version`, statewalker-root#262 and #543; `node`, `wrangler`,
   * `celld`). Without it, the server runs one version of each, and such fragments are not upgraded.
   */
  readonly versions?: boolean;
  /**
   * With `versions`: the class migration keys the server's runtime applies (`celld`:
   * `new_sqlite_classes`). An upgrade bringing a migration with another key is refused. None:
   * every key.
   */
  readonly classMigrations?: readonly string[];
  /**
   * `server` only: the server takes each fragment's secrets from the page (`POST
   * /_launch/fragments/<id>/secrets`, statewalker/statewalker-platform#103 and #111; `node`,
   * `wrangler`, `celld`). Without it, the page sends none and server halves get none.
   */
  readonly secrets?: boolean;
}

/** The archive a profile records for fragment `id`, as `startFragmentServers` asks for it. */
export function recordedArchiveOf(profile: {
  get(key: string): unknown;
}): (id: string) => Promise<string | undefined> {
  return async (id) =>
    ((await profile.get(fragmentRecordKey(id))) as FragmentRecord | undefined)?.archive;
}

/** launch.json, or `none` when the page has none. */
export async function readLaunchConfig(base: URL): Promise<LaunchConfig> {
  const response = await fetch(new URL("launch.json", base));
  if (!response.ok) return { fragments: "none" };
  return (await response.json()) as LaunchConfig;
}

/**
 * Under a launch configuration other than `browser`, drops the router ServiceWorker a `browser`
 * launch left in this origin (statewalker/statewalker-platform#89): it would answer `/fragments/…`
 * itself, with 503 "the project has no tab running it". Resolves true when that worker controls
 * this page, which then has to load again, uncontrolled.
 */
export async function dropFragmentsServiceWorker(base: URL): Promise<boolean> {
  const registration = await navigator.serviceWorker?.getRegistration(base.href);
  const worker = registration?.active ?? registration?.waiting ?? registration?.installing;
  if (
    !registration ||
    !worker ||
    new URL(worker.scriptURL).pathname !== new URL("fragments-sw.js", base).pathname
  )
    return false;
  await registration.unregister();
  return navigator.serviceWorker.controller !== null;
}

/**
 * What the pool needs of the fragments' secrets (system.profile's `FragmentSecrets` fits): a
 * fragment's own values by env binding name, and a call on every change that may alter them.
 */
export interface ServerSecrets {
  bindings(fragment: string): Promise<Record<string, string>>;
  observe(listener: () => void): () => void;
}

/** The names a project's configuration already binds: a secret never replaces one of them. */
function boundNames(config: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const value of Object.values(config)) {
    const list = Array.isArray(value)
      ? value
      : value &&
          typeof value === "object" &&
          Array.isArray((value as { bindings?: unknown }).bindings)
        ? (value as { bindings: unknown[] }).bindings
        : [];
    for (const item of list) {
      const name =
        (item as { binding?: unknown; name?: unknown } | null)?.binding ??
        (item as { name?: unknown } | null)?.name;
      if (typeof name === "string") names.add(name);
    }
  }
  return names;
}

/** A digest of a fragment's bindings, to tell whether they changed without keeping the values. */
async function fingerprint(bindings: Record<string, string>): Promise<string> {
  const text = JSON.stringify(Object.entries(bindings).sort(([a], [b]) => a.localeCompare(b)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface FragmentServers {
  readonly pool: FragmentTabs;
  /** The archive whose server half the pool runs for `id`, or undefined. */
  loadedArchive(id: string): string | undefined;
  /**
   * What CellB could not apply when it last loaded `id`'s server half (its shards' `unsupported`):
   * a class migration that did not apply among them, `migrations[<tag>]: …`.
   */
  unsupported(id: string): readonly string[];
  /** Settles once the pool has followed the kernel's latest change. */
  settled(): Promise<void>;
  /**
   * "Remove with data": the fragment's DO storage deleted in every shard this tab runs (its
   * SQLite pool and files), after the passes queued before it. The kernel calls it while removing
   * the fragment, so the next pass finds it gone and leaves it.
   */
  removeData(id: string): Promise<void>;
  /**
   * Settles once a pass after this call has the fragment's server half loaded, or rejects with
   * why it could not load (its archive's bundle missing, the shard refusing it). A failed load
   * is tried again by the next call: the shell's activation of the fragment, and its retry.
   */
  ensure(id: string): Promise<void>;
  /**
   * A WebSocket to a server half (`ws://<origin>/…/fragments/<id>/…`): the router ServiceWorker
   * hands it to the shard running the fragment, its frames on a MessagePort (a ServiceWorker
   * cannot hold a socket).
   */
  socket(url: string, protocols?: string | string[]): WebSocket;
  close(): Promise<void>;
}

/**
 * Starts the server halves in this origin: registers the router ServiceWorker, joins the shard
 * pool and keeps it in step with the kernel's fragments.
 */
export async function startFragmentServers(
  kernel: Kernel,
  base: URL,
  launch: LaunchConfig,
  secrets?: ServerSecrets,
  /**
   * The folder of a fragment's archive at a version (statewalker-root#262: an upgrade's archive is
   * `archives/<id>@<version>/`); `archives/<id>/` by default.
   */
  rootOf: (id: string, version: string) => Promise<URL> = async (id) =>
    new URL(`archives/${id}/`, base),
  /**
   * The archive the profile records for fragment `id` (`fragments/<id>`), which every tab shares:
   * the pool is never given another. None: the kernel's archive is taken as it is.
   */
  recordedArchive?: (id: string) => Promise<string | undefined>,
): Promise<FragmentServers> {
  // The ServiceWorker's scope is the app's folder: its pages, and `fragments/…` below it.
  const registration = await navigator.serviceWorker.register(new URL("fragments-sw.js", base), {
    type: "module",
    scope: base.pathname,
  });
  const serviceWorker = async (): Promise<ServiceWorker> => {
    await navigator.serviceWorker.ready;
    const worker = registration.active ?? registration.waiting ?? registration.installing;
    if (!worker) throw new Error("the fragments ServiceWorker did not start");
    return worker;
  };
  const pool = await joinFragmentShards({
    shards: launch.shards ?? 2,
    basePath: base.pathname,
    spawn: () => new Worker(new URL("fragment-shard.js", base), { type: "module" }),
    serviceWorker,
    ...(launch.peerId ? { peerId: launch.peerId } : {}),
  });

  /** A fragment's server half as a shard loads it: its wrangler.jsonc and its built bundle. */
  const archives = new Map<
    string,
    Promise<{ config: Record<string, unknown>; code: { bundle: string } }>
  >();
  const archiveOf = (fragment: InstalledFragment) => {
    let archive = archives.get(fragment.archive);
    if (!archive) {
      const dir = fragment.manifest.aspects.server?.dir ?? "server";
      archive = (async () => {
        // The version's own code: an upgrade swaps the bundle with the config.
        const root = await rootOf(fragment.id, fragment.manifest.version);
        const bundle = await fetch(new URL(`${dir}/bundle.js`, root));
        if (!bundle.ok) throw new Error(`${fragment.id}: no server bundle (${bundle.status})`);
        const wrangler = fragment.files["wrangler.jsonc"];
        if (wrangler === undefined) throw new Error(`${fragment.id}: no wrangler.jsonc`);
        return {
          config: parseJsonc(wrangler).value as Record<string, unknown>,
          code: { bundle: await bundle.text() },
        };
      })();
      archives.set(fragment.archive, archive);
      // A fetch that failed is tried again on the next pass, not remembered.
      archive.catch(() => {
        if (archives.get(fragment.archive) === archive) archives.delete(fragment.archive);
      });
    }
    return archive;
  };

  /** The archive each fragment's loaded server half came from. */
  const loaded = new Map<string, string>();
  /** The fingerprint of the secrets each loaded server half was given. */
  const loadedSecrets = new Map<string, string>();
  /** What CellB could not apply when it last loaded each server half. */
  const unsupported = new Map<string, readonly string[]>();

  /** The project of a fragment's server half: its archive's, its own secrets as `vars`. */
  const projectOf = async (fragment: InstalledFragment) => {
    const archive = await archiveOf(fragment);
    const bindings = (await secrets?.bindings(fragment.id)) ?? {};
    const taken = boundNames(archive.config);
    const vars: Record<string, unknown> = {
      ...((archive.config.vars as Record<string, unknown> | undefined) ?? {}),
    };
    for (const [name, value] of Object.entries(bindings)) {
      if (taken.has(name) || Object.hasOwn(vars, name)) {
        console.warn(
          `[fragments] ${fragment.id}: the secret ${name} would replace a binding; left out`,
        );
        continue;
      }
      vars[name] = value;
    }
    return {
      project: { config: { ...archive.config, vars }, code: archive.code },
      secrets: await fingerprint(bindings),
    };
  };
  /** Why each fragment's server half did not follow the kernel on the last pass. */
  const failures = new Map<string, unknown>();

  /** Throws when the profile records another archive of `fragment` than this tab's kernel runs. */
  const assertRecorded = async (fragment: InstalledFragment) => {
    const recorded = await recordedArchive?.(fragment.id);
    if (recorded !== undefined && recorded !== fragment.archive)
      throw new Error(
        `${fragment.id}: this tab runs ${fragment.manifest.version} (${fragment.archive}), the profile records ${recorded}: the pool waits for this tab to follow it`,
      );
  };

  /** One fragment made to match the kernel: loaded, reloaded on a new archive, enabled or disabled. */
  const follow = async (fragment: InstalledFragment, want: "enabled" | "disabled") => {
    // Another tab upgraded or rolled it back, and this tab's kernel has not followed yet: adding
    // this archive would replace the recorded one in every tab. Checked first, and again right
    // before each write to the pool, since another tab may upgrade while this pass awaits.
    await assertRecorded(fragment);
    let state = pool.state(fragment.id);
    const next = want === "enabled" || state === undefined ? await projectOf(fragment) : undefined;
    // An upgrade (or a rollback) brought another archive, or its secrets changed: its server half
    // is loaded afresh, its data kept.
    if (
      state !== undefined &&
      (loaded.get(fragment.id) !== fragment.archive ||
        (next !== undefined && loadedSecrets.get(fragment.id) !== next.secrets))
    ) {
      await pool.remove(fragment.id);
      loaded.delete(fragment.id);
      loadedSecrets.delete(fragment.id);
      state = undefined;
    }
    if (state === want) return;
    if (state === undefined) {
      const { project, secrets: digest } = next ?? (await projectOf(fragment));
      await assertRecorded(fragment);
      unsupported.set(fragment.id, (await pool.add(fragment.id, project)).unsupported);
      loaded.set(fragment.id, fragment.archive);
      loadedSecrets.set(fragment.id, digest);
      if (want === "disabled") await pool.disable(fragment.id);
    } else if (want === "disabled") await pool.disable(fragment.id);
    else {
      await assertRecorded(fragment);
      unsupported.set(fragment.id, (await pool.enable(fragment.id)).unsupported);
    }
  };

  /**
   * One pass: the pool made to match the kernel's fragments with a server aspect. A fragment that
   * fails (its server half cannot load) is reported and left; the others still follow.
   */
  const sync = async () => {
    const installed = kernel.slots.getSnapshot(installedFragmentsSlot);
    const resolved = kernel.slots.getSnapshot(resolvedFragmentsSlot);
    for (const id of pool.ids())
      if (!installed.get(id)?.manifest.aspects.server) {
        await pool.remove(id);
        loaded.delete(id);
        loadedSecrets.delete(id);
      }
    for (const fragment of installed.values()) {
      if (!fragment.manifest.aspects.server) continue;
      try {
        await follow(fragment, resolved.has(fragment.id) ? "enabled" : "disabled");
        failures.delete(fragment.id);
      } catch (error) {
        failures.set(fragment.id, error);
        console.error(
          `[fragments] ${fragment.id}: its server half did not follow the kernel:`,
          error,
        );
      }
    }
  };
  // Passes run one after another; a change during one runs another after it.
  let queue: Promise<void> = Promise.resolve();
  const schedule = () => {
    queue = queue.then(sync).catch((error: unknown) => {
      console.error("[fragments] the server halves did not follow the kernel:", error);
    });
    return queue;
  };
  const stopInstalled = kernel.slots.observe(installedFragmentsSlot, () => void schedule());
  const stopResolved = kernel.slots.observe(resolvedFragmentsSlot, () => void schedule());
  const stopSecrets = secrets?.observe(() => void schedule());
  await schedule();
  // Sockets through the router ServiceWorker, which hands each to the shard running its fragment.
  const Socket = createWebSocketClass(serviceWorkerConnector(serviceWorker));
  return {
    pool,
    socket: (url, protocols) => new Socket(url, protocols),
    loadedArchive: (id) => loaded.get(id),
    unsupported: (id) => unsupported.get(id) ?? [],
    settled: () => queue,
    async ensure(id) {
      await schedule();
      if (failures.has(id)) throw failures.get(id);
      if (!loaded.has(id))
        throw new Error(`${id}: its server half is not loaded (not installed with one)`);
    },
    removeData(id) {
      const removed = queue.then(async () => {
        await pool.remove(id, { withData: true });
        loaded.delete(id);
        loadedSecrets.delete(id);
      });
      // The queue goes on whatever this removal does; the caller gets its outcome.
      queue = removed.catch((error: unknown) => {
        console.error(`[fragments] ${id}: its data was not removed:`, error);
      });
      return removed;
    },
    async close() {
      stopInstalled();
      stopResolved();
      stopSecrets?.();
      await queue;
      await pool.close();
    },
  };
}
