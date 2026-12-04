// The shell's entry: boot the platform, render the workbench in the device mode the window's
// width gives, and keep the open views in the URL (src/url-layout.ts says which layout wins).
import "@statewalker/system.workbench/theme.css";
import "@statewalker/system.workbench/client.css";
import "@statewalker/system.a2ui/client.css";
import "@statewalker/system.appearance/client.css";
import "@statewalker/system.settings/client.css";
import "@statewalker/system.fragments/client.css";
import "@statewalker/system.profile/client.css";
import "@statewalker/system.l10n/client.css";
import "./app.css";
import {
  type ClassMigration,
  type InstalledFragment,
  installedFragmentsSlot,
  type Kernel,
} from "@statewalker/kernel.core";
import { createSurfaceDock } from "@statewalker/system.a2ui/client";
import { applyAppearance, BrandMark } from "@statewalker/system.appearance/client";
import { LanguagePicker } from "@statewalker/system.l10n/client";
import type { FragmentSecrets, ProfileStore } from "@statewalker/system.profile";
import { createStorageProfile } from "@statewalker/system.profile";
import { WorkbenchView } from "@statewalker/system.workbench/client";
import { createRoot } from "react-dom/client";
import application from "../application.json" with { type: "json" };
import { archiveRoots, boot } from "./boot.js";
import { answerRelayed, serveOverLaunchServer, serveOverServiceWorker } from "./endpoints.js";
import {
  dropFragmentsServiceWorker,
  readLaunchConfig,
  recordedArchiveOf,
} from "./fragment-servers.js";
import { createPlacement, type FragmentRoute, type Placement, ROUTES_KEY } from "./placement.js";
import { type ServerSecrets, sendServerSecrets } from "./server-secrets.js";
import { createTabSignals, type TabSignals } from "./tab-signals.js";
import { bindLayoutToUrl } from "./url-layout.js";

declare global {
  interface Window {
    /** The signals between the app's open tabs (statewalker/statewalker-platform#131). */
    tabSignals?: TabSignals;
    /** The secrets this tab sends to a server host (launch.json `secrets`). */
    serverSecrets?: ServerSecrets;
  }
}

const base = new URL(".", document.baseURI);
// The fragments' server halves, as the launch configuration says (launch.json): in this origin on
// CellB (`browser`), or by the server the page came from (`server`), or none.
const launch = await readLaunchConfig(base);
window.launch = launch;
// A `browser` launch's ServiceWorker left in this origin would answer `/fragments/…` in its place.
if (launch.fragments !== "browser" && (await dropFragmentsServiceWorker(base))) {
  location.reload();
  await new Promise<never>(() => {});
}
// Where each fragment's server half is served (statewalker/statewalker-root#263): the route table
// in the profile (the boot's own storage and prefix), read before boot, so that the client halves'
// first requests already go to the fragments' homes.
const routesProfile = createStorageProfile(localStorage, `${application.id}:`);
const placement: Placement = createPlacement({
  base: base.href,
  profile: routesProfile,
  routes: (routesProfile.get(ROUTES_KEY) ?? {}) as Record<string, FragmentRoute>,
  launch: launch.fragments,
  version: (id) =>
    platform?.kernel.slots.getSnapshot(platform.slots.installed).get(id)?.manifest.version,
});
window.placement = placement;
// The app's open tabs tell one another of an upgrade or a rollback, and follow it (#131).
const tabs = createTabSignals(application.id);
window.tabSignals = tabs;
/** The kernel, once boot has installed the app's fragments: the server halves start then. */
interface KernelKnown {
  readonly kernel: Kernel;
  readonly secrets: FragmentSecrets;
  readonly profile: ProfileStore;
}
let kernelKnown!: (known: KernelKnown) => void;
const kernel = new Promise<KernelKnown>((resolve) => {
  kernelKnown = resolve;
});
/** The current attempt to start the server halves in this origin; none after a failed one. */
let attempt: Promise<void> | undefined;

/**
 * Settles once requests can reach the server halves. In this origin it starts them, once the
 * kernel is known; a start that failed is tried again by the next caller (a request, a fragment's
 * activation or its retry), not remembered.
 */
function ready(): Promise<void> {
  if (launch.fragments !== "browser") return Promise.resolve();
  attempt ??= kernel
    .then(async (known) => {
      const { startFragmentServers } = await import("./fragment-servers.js");
      // Each server half with its own secrets as env bindings (statewalker-root#265).
      const roots = archiveRoots(base);
      window.fragmentServers = await startFragmentServers(
        known.kernel,
        base,
        launch,
        known.secrets,
        (id, version) => roots.rootOf(id, version),
        // The pool never runs an archive the shared profile does not record (#131).
        recordedArchiveOf(known.profile),
      );
    })
    .catch((error: unknown) => {
      attempt = undefined;
      console.error("[fragments] the server halves did not start:", error);
      throw new Error(
        `the server halves did not start: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    });
  return attempt;
}
/** How long a fragment's activation waits for its server half: then it fails, retryable. */
const SERVER_HALF_TIMEOUT = 30_000;

/** `promise`, or a rejection with `message` once `ms` have passed. */
function within<T>(ms: number, promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Whether what CellB could not apply when it loaded a server half includes migration `tag`: the
 * tag did not apply (statewalker-root#262). Throws with CellB's lines then.
 */
function checkMigration(id: string, migration: ClassMigration, unsupported: readonly string[]) {
  const failed = unsupported.filter((line) => line.startsWith(`migrations[${migration.tag}]`));
  if (failed.length)
    throw new Error(`${id}: migration ${migration.tag} did not apply: ${failed.join("; ")}`);
}

/**
 * Each migration using a key `allowed` lacks, as `<tag> (<key>, …)`; none when `allowed` is
 * undefined. The launch says the same (scripts/dev-migrations.mjs).
 */
function unsupportedMigrations(
  migrations: readonly ClassMigration[],
  allowed: readonly string[] | undefined,
): string[] {
  if (!allowed) return [];
  return migrations.flatMap((migration) => {
    const keys = Object.entries(migration)
      .filter(([key, value]) => key !== "tag" && Array.isArray(value) && value.length > 0)
      .map(([key]) => key)
      .filter((key) => !allowed.includes(key));
    return keys.length ? [`${migration.tag} (${keys.join(", ")})`] : [];
  });
}

/** The server's kernel, once boot has it: the versions its fragments are installed at. */
let serverKernel: Kernel | undefined;

/**
 * `server` with `versions` (node): the version of `id` the kernel has installed, run by the server
 * (statewalker-root#262): a no-op when it runs that one already. Answers what CellB could not apply.
 */
async function swapServerHalf(id: string): Promise<readonly string[]> {
  const version = serverKernel?.slots.getSnapshot(installedFragmentsSlot).get(id)?.manifest.version;
  if (version === undefined) throw new Error(`${id} is not installed`);
  // Placed on another host (#263): that host runs it, and upgrades are refused (upgradeRefusal).
  if (placement.routeOf(id) !== "local") return [];
  const response = await fetch(
    new URL(`_launch/fragments/${encodeURIComponent(id)}/version`, base),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version }),
    },
  );
  if (!response.ok)
    throw new Error(
      `${id} ${version}: this host did not run it (${response.status} ${await response.text()})`,
    );
  const answer = (await response.json()) as { version?: string; unsupported?: string[] };
  const unsupported = answer.unsupported ?? [];
  if (answer.version !== version)
    throw new Error(
      `${id}: this host runs ${answer.version ?? "no version of it"}, not ${version}`,
    );
  if (unsupported.length)
    console.warn(`[fragments] ${id} ${version}: unsupported: ${unsupported.join("; ")}`);
  return unsupported;
}

const platform = await boot({
  base,
  tabs,
  // Who cannot run another version of a server half (statewalker-root#262): the host of a fragment
  // placed elsewhere is that host, a server running one version of each, and a runtime that cannot
  // apply the version's class migrations (celld, #543).
  upgradeRefusal: (fragment, target) => {
    if (!fragment.manifest.aspects.server || launch.fragments === "none") return undefined;
    const home = placement.routeOf(fragment.id);
    if (home !== "local")
      return `${fragment.id} runs on another host (${home}): move it back here to upgrade or roll it back`;
    if (launch.fragments === "server" && !launch.versions)
      return `this host runs one version of each server half: it cannot run another version of ${fragment.id}`;
    // A migration the host's runtime cannot apply (celld: no class renames or deletions, #543).
    const allowed = launch.fragments === "server" ? launch.classMigrations : undefined;
    const refused = target ? unsupportedMigrations(target.migrations, allowed) : [];
    if (allowed && refused.length)
      return `this host applies ${allowed.join(", ")} migrations only: ${fragment.id} ${target?.version} brings ${refused.join(", ")}`;
    return undefined;
  },
  locale: navigator.language,
  // What the host offers fragments (a Node host: host-jobs, #411).
  ...(launch.bindings ? { bindings: launch.bindings } : {}),
  // A fragment placed on another host: its tasks are queued and served there (#410).
  taskHome: (id) => {
    const host = placement.routeOf(id);
    if (!host.startsWith("url:")) return undefined;
    // A base URL, as placement resolves it: `fragments/…` stays under its path.
    const url = host.slice(4);
    return url.endsWith("/") ? url : `${url}/`;
  },
  ...(launch.fragments === "none"
    ? {}
    : {
        servers: {
          base: base.href,
          // A fragment with a server aspect, while the kernel has it installed.
          available: (id) =>
            platform?.kernel.slots.getSnapshot(platform.slots.installed).get(id)?.manifest.aspects
              .server !== undefined,
          ready,
          // Each request to the fragment's home, as the route table says.
          fetch: async (request) => fetch(await placement.route(request)),
          // A socket to a server half (statewalker-root#532): in this origin through the router
          // ServiceWorker to the shard pool, on a server host a WebSocket to the fragment's home.
          connect: (url, protocols) => {
            if (launch.fragments === "browser") {
              const pool = window.fragmentServers;
              if (!pool) throw new Error("the server halves have not started");
              return pool.socket(url, protocols);
            }
            const http = url.replace(/^ws/, "http");
            return new WebSocket(placement.routeUrl(http).replace(/^http/, "ws"), protocols);
          },
        },
        // In this origin, the server halves start once the kernel has the app's fragments,
        // before their client halves activate: a fragment is active once its server half runs,
        // failed (and retryable) when it cannot load. The DOs' storage is the shard pool's; a
        // server host keeps its own.
        ...(launch.fragments === "browser"
          ? {
              started: (
                k: Kernel,
                system: { readonly secrets: FragmentSecrets; readonly profile: ProfileStore },
              ) => {
                kernelKnown({ kernel: k, secrets: system.secrets, profile: system.profile });
                // Started beside the shell; each activation waiting on it reports a failure.
                ready().catch(() => {});
              },
              serverHalf: (id: string) =>
                within(
                  SERVER_HALF_TIMEOUT,
                  ready().then(() => window.fragmentServers?.ensure(id)),
                  `${id}: its server half did not start within ${SERVER_HALF_TIMEOUT / 1000} s`,
                ),
              // The shard pool follows the kernel: it loads the swapped-in archive, and CellB applies
              // its migrations there, once per tag, recorded in the pool's storage.
              migrateServerHalf: async (fragment: InstalledFragment, migration: ClassMigration) => {
                await within(
                  SERVER_HALF_TIMEOUT,
                  ready().then(() => window.fragmentServers?.ensure(fragment.id)),
                  `${fragment.id}: its server half did not start within ${SERVER_HALF_TIMEOUT / 1000} s`,
                );
                checkMigration(
                  fragment.id,
                  migration,
                  window.fragmentServers?.unsupported(fragment.id) ?? [],
                );
              },
              removeServerData: async (id: string) => {
                await ready();
                await window.fragmentServers?.removeData(id);
              },
            }
          : {
              started: (
                k: Kernel,
                system: { readonly secrets: FragmentSecrets; readonly profile: ProfileStore },
              ) => {
                serverKernel = k;
                // Each fragment's secrets, sent from this tab's vault to the server (#103, #111).
                if (launch.secrets)
                  window.serverSecrets = sendServerSecrets(system.secrets, {
                    base,
                    local: (id) => placement.routeOf(id) === "local",
                  });
              },
              ...(launch.versions
                ? {
                    // The server runs the version the kernel has installed (statewalker-root#262).
                    serverHalf: async (id: string) => {
                      await swapServerHalf(id);
                    },
                    migrateServerHalf: async (
                      fragment: InstalledFragment,
                      migration: ClassMigration,
                    ) => checkMigration(fragment.id, migration, await swapServerHalf(fragment.id)),
                  }
                : {}),
              // The server the page came from deletes the server half's data
              // (scripts/launch.mjs); one that cannot refuses, and the kernel keeps its record.
              removeServerData: async (id: string) => {
                const response = await fetch(
                  new URL(`_launch/fragments/${encodeURIComponent(id)}/data/remove`, base),
                  { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
                );
                if (!response.ok)
                  throw new Error(
                    `${id}: this host did not remove its data (${response.status} ${await response.text()})`,
                  );
              },
            }),
      }),
});
window.platform = platform;
// The HTTP and MCP endpoints the host relays to this page (statewalker-root#260): the fragment
// index, `http`-exposed commands and MCP, answered from the bus as the caller's capability allows.
{
  const answer = answerRelayed(platform.endpoints, base, launch.peerId);
  if (launch.fragments === "browser") window.endpointsServed = serveOverServiceWorker(answer);
  else if (launch.fragments === "server")
    window.endpointsServed = serveOverLaunchServer(base, answer);
}
// A Move or a route change: system.tasks' runners follow the fragment to its new home.
placement.observe(() => platform.tasks?.rehome());
// The brand's tokens, light or dark, its name and its logo, set on the page and kept set.
applyAppearance(platform.appearance);
// Surfaces popped out (by the user, or by system.workbench/open-surface) show in the dock.
platform.workbench.setSurfaceSource(createSurfaceDock(platform.a2ui));
const app = document.getElementById("app");
if (!app) throw new Error("no #app element");
createRoot(app).render(
  <div className="app-frame">
    <div className="app-top">
      <BrandMark appearance={platform.appearance} />
      {/* The interface language, switched live: the chrome and the views follow, no reload. */}
      <div className="app-language">
        <LanguagePicker l10n={platform.l10n} />
      </div>
    </div>
    <div className="app-workbench">
      <WorkbenchView workbench={platform.workbench} />
    </div>
  </div>,
);
// The views the URL state names win: they open in the current device mode's layout (and are saved
// there). Otherwise the mode's saved layout shows, else the application's default layout; the URL
// then follows the open views, and they follow it.
await bindLayoutToUrl(platform.workbench, platform.host.services.urlState);
