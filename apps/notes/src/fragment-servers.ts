// The server halves of the app's fragments in the browser (statewalker/statewalker-root#259): the
// launch configuration `browser` (launch.json) runs them on CellB in this origin. A ServiceWorker
// (`fragments-sw.js`, CellB's router) routes `/fragments/{id}/…` to a pool of shard workers shared by
// the tabs (`fragment-shard.js`), each holding every fragment's project, and each request reaches
// the fragment's DO at `idFromName(<id>)`.
//
// The pool follows the kernel: a fragment with a server aspect is loaded while the kernel has it
// resolved, kept known as disabled (the router answers 503, without waking a DO) while it is
// installed but not resolved, and dropped (404) once it is removed.
import { type FragmentTabs, joinFragmentShards } from "@statewalker/cellb/tabs";
import {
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

export interface FragmentServers {
  readonly pool: FragmentTabs;
  /** The archive whose server half the pool runs for `id`, or undefined. */
  loadedArchive(id: string): string | undefined;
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
  const archives = new Map<string, Promise<{ config: object; code: { bundle: string } }>>();
  const archiveOf = (fragment: InstalledFragment) => {
    let archive = archives.get(fragment.archive);
    if (!archive) {
      const root = new URL(`archives/${fragment.id}/`, base);
      const dir = fragment.manifest.aspects.server?.dir ?? "server";
      archive = (async () => {
        const bundle = await fetch(new URL(`${dir}/bundle.js`, root));
        if (!bundle.ok) throw new Error(`${fragment.id}: no server bundle (${bundle.status})`);
        const wrangler = fragment.files["wrangler.jsonc"];
        if (wrangler === undefined) throw new Error(`${fragment.id}: no wrangler.jsonc`);
        return {
          config: parseJsonc(wrangler).value as object,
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
  /** Why each fragment's server half did not follow the kernel on the last pass. */
  const failures = new Map<string, unknown>();

  /** One fragment made to match the kernel: loaded, reloaded on a new archive, enabled or disabled. */
  const follow = async (fragment: InstalledFragment, want: "enabled" | "disabled") => {
    let state = pool.state(fragment.id);
    // An upgrade (or a rollback) brought another archive: its server half is loaded afresh.
    if (state !== undefined && loaded.get(fragment.id) !== fragment.archive) {
      await pool.remove(fragment.id);
      loaded.delete(fragment.id);
      state = undefined;
    }
    if (state === want) return;
    if (state === undefined) {
      await pool.add(fragment.id, await archiveOf(fragment));
      loaded.set(fragment.id, fragment.archive);
      if (want === "disabled") await pool.disable(fragment.id);
    } else if (want === "disabled") await pool.disable(fragment.id);
    else await pool.enable(fragment.id);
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
  await schedule();
  return {
    pool,
    loadedArchive: (id) => loaded.get(id),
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
      await queue;
      await pool.close();
    },
  };
}
