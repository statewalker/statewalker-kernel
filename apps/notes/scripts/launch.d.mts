import type { FragmentHost } from "@statewalker/cellb/node";

/** The launch configurations: who serves the fragments' server halves. */
export type Runtime = "browser" | "node" | "wrangler" | "celld";

export interface Launched {
  readonly mode: Runtime;
  /** The app's base URL, ending with `/`. */
  readonly url: string;
  /** The fragment host (node only). */
  readonly host?: FragmentHost;
  /** Each server half's own dev server address, by fragment id (wrangler and celld only). */
  readonly workerBases?: () => Map<string, string>;
  /**
   * Disables or enables a server half on this host (node, wrangler, celld): disabled, it answers
   * 503 without its DO waking. In the browser, the shard pool does (`window.fragmentServers`).
   */
  readonly setEnabled?: (id: string, on: boolean) => Promise<void>;
  /**
   * "Remove with data" of a server half on this host (node, wrangler, celld): its DO data deleted,
   * and the server half started again empty, at the version the host offers.
   */
  readonly removeData?: (id: string) => Promise<void>;
  /**
   * A fragment's secrets on this host (node, wrangler, celld), as `POST
   * /_launch/fragments/<id>/secrets` sets them: kept in memory, the server half loaded again with
   * them sealed (scripts/sealed-vars.mjs), its data kept. An empty set removes them.
   */
  readonly setSecrets?: (
    id: string,
    bindings: Record<string, string>,
  ) => Promise<{ reloaded: boolean }>;
  /**
   * What the host could not apply when it last loaded a server half, a migration among them (node:
   * CellB's lines; wrangler and celld apply them or refuse the version, so none).
   */
  readonly unsupported?: (id: string) => readonly string[];
  close(): Promise<void>;
}

/** The fragments whose server halves a server host runs (core, then the app's): id and folder. */
export function serverFragments(): { id: string; dir: string; version: string }[];

/** Where the `celld` configuration finds celld: CELLD_BIN, else ~/.cache/celld/celld. */
export function celldBin(): string;

/** Serve the built app in a launch configuration. */
export function launch(
  mode: Runtime,
  options?: {
    port?: number;
    data?: string;
    peerId?: string;
    /**
     * node: the origins of other hosts' pages this host lets in (CORS), as the home a fragment was
     * moved to (statewalker-root#263).
     */
    allowOrigins?: string[];
    /** node: the fragments it runs from the start (default: every server half). */
    fragments?: string[];
    /** node: the version it offers of a fragment, for a host offering another one. */
    versions?: Record<string, string>;
  },
): Promise<Launched>;
