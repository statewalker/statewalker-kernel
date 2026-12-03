// The shell's boot: the kernel with its core fragments (system.profile, the user's profile in
// localStorage; system.commands, gated by system.security (peers' and agents' capabilities);
// system.security; system.agents, agent sessions the user may turn off, notes working the same
// without them; system.workbench, its chrome running commands on system.commands'
// bus and keeping its layouts per device mode in the profile; system.a2ui; system.appearance;
// system.host with the browser's host services as defaults; system.settings, every fragment's
// settings in one view, the values in the profile; system.fragments, the fragment manager), the client API (commands, dialogs,
// notifications, host services, settings) and the A2UI model installed, the vault (system.profile:
// secrets encrypted in the profile, a remembered key in IndexedDB, passkeys through WebAuthn PRF)
// loaded, and the app's fragments fetched,
// installed, enabled and activated. The application definition (application.json) gives
// system.appearance its brand and the kernel its baseline fragments: installed on a fresh profile,
// restored from the profile afterwards; its default layout is the workbench's default layout for
// every device mode. React-free; main.tsx renders the result.
import { type ClientServersHost, installClient } from "@statewalker/client.core";
import {
  type ActivationContext,
  type ArchiveStore,
  activeFragmentsSlot,
  type ClassMigration,
  createKernel,
  createProfileArchiveStore,
  enabledFragmentsSlot,
  type FragmentFiles,
  FragmentLifecycleError,
  type FragmentRecord,
  fragmentRecordKey,
  type InstalledFragment,
  installedFragmentsSlot,
  isSystemId,
  type Kernel,
  parseJsonc,
  resolvedFragmentsSlot,
} from "@statewalker/kernel.core";
import { createBrowserHostServices } from "@statewalker/platform.browser";
import { Slots } from "@statewalker/shared-slots";
import {
  type A2ui,
  createSystemA2ui,
  installA2ui,
  SYSTEM_A2UI_ID,
  systemA2uiArchive,
} from "@statewalker/system.a2ui";
import {
  type Agents,
  createSystemAgents,
  SYSTEM_AGENTS_ID,
  systemAgentsArchive,
} from "@statewalker/system.agents";
import {
  type Appearance,
  type BrandData,
  createSystemAppearance,
  SYSTEM_APPEARANCE_ID,
  systemAppearanceArchive,
} from "@statewalker/system.appearance";
import {
  type CommandBus,
  type CommandEndpoints,
  createCommandEndpoints,
  createSystemCommands,
  SYSTEM_COMMANDS_ID,
  systemCommandsArchive,
} from "@statewalker/system.commands";
import {
  createFragmentManager,
  type FragmentCatalog,
  type FragmentManager,
  SYSTEM_FRAGMENTS_ID,
  systemFragmentsArchive,
  type UpgradeTarget,
} from "@statewalker/system.fragments";
import {
  createSystemHost,
  SYSTEM_HOST_ID,
  type SystemHost,
  systemHostArchive,
} from "@statewalker/system.host";
import {
  createSystemL10n,
  type L10n,
  SYSTEM_L10N_ID,
  systemL10nArchive,
} from "@statewalker/system.l10n";
import {
  createIndexedDbKeyStore,
  createSystemProfile,
  createWebAuthnPasskeys,
  type FragmentSecrets,
  type ProfileStore,
  SYSTEM_PROFILE_ID,
  systemProfileArchive,
  type Vault,
} from "@statewalker/system.profile";
import {
  createSystemSecurity,
  SYSTEM_SECURITY_ID,
  type SystemSecurity,
  systemSecurityArchive,
} from "@statewalker/system.security";
import {
  createSystemSettings,
  type Settings,
  SYSTEM_SETTINGS_ID,
  systemSettingsArchive,
} from "@statewalker/system.settings";
import {
  createSystemTasks,
  type QueueOperation,
  type QueueStore,
  queueErrorFromData,
  remoteQueueStore,
  SYSTEM_TASKS_ID,
  type SystemTasks,
  systemTasksArchive,
} from "@statewalker/system.tasks";
import {
  createSystemWorkbench,
  deviceModeOf,
  type LayoutContribution,
  SYSTEM_WORKBENCH_ID,
  systemWorkbenchArchive,
  type Workbench,
} from "@statewalker/system.workbench";
import application from "../application.json" with { type: "json" };
import platform from "../platform.json" with { type: "json" };
import { type AppPoints, createAppPoints } from "./app-points.js";
import { reinstallFromProfile } from "./archive-choice.js";
import { FRAGMENT_ARCHIVE_TOPIC, type TabSignals } from "./tab-signals.js";

/** What the shell runs: also `window.platform`, for tests and the console. */
export interface Platform {
  readonly kernel: Kernel;
  readonly commands: CommandBus;
  readonly workbench: Workbench;
  readonly a2ui: A2ui;
  /** The user's profile on this device (system.profile): kernel records, layouts per mode. */
  readonly profile: ProfileStore;
  /**
   * The secrets vault (system.profile): its state is public, its secrets need an unlock. On
   * `window.platform` like the rest, for tests and the console: page code has the origin's
   * authority anyway (statewalker-root ADR 2026-11-19-code-kinds-and-trust).
   */
  readonly vault: Vault;
  /**
   * The fragments' secrets (system.profile, statewalker-root#265): declared on the `secrets` point,
   * entered in the settings view, given to each server half as its env bindings.
   */
  readonly secrets: FragmentSecrets;
  readonly appearance: Appearance;
  /** system.settings: every enabled fragment's settings page, the values in the profile. */
  readonly settings: Settings;
  /** The interface language and every fragment's texts in it (system.l10n). */
  readonly l10n: L10n;
  /** system.fragments: the app's fragments installed with the user's consent, and their lifecycle. */
  readonly fragments: FragmentManager;
  /**
   * system.agents, the one core fragment the user may turn off (in the Fragments view): notes
   * works the same without it (statewalker-root#271).
   */
  readonly agents: Agents;
  /** system.tasks, where server halves run: `rehome()` once a fragment's route changes. */
  readonly tasks?: SystemTasks;
  /** The application definition this shell runs (application.json). */
  readonly application: ApplicationDefinition;
  /** Whether this run started from a fresh profile (and installed the baseline). */
  readonly firstRun: boolean;
  /**
   * system.security: the capabilities of principals other than the user (peers, agents) and the
   * user's policy; the gate of the bus. Its key lives in this page only, for now.
   */
  readonly security: Pick<SystemSecurity, "issue" | "revoke" | "policy" | "setPolicy" | "mayCall">;
  /**
   * The HTTP and MCP endpoints of the bus (statewalker-root#260): the index, `http`-exposed
   * commands and MCP, as the host relays them to this page (src/endpoints.ts).
   */
  readonly endpoints: CommandEndpoints;
  /** The kernel's lifecycle slots, for tests and the console. */
  readonly slots: {
    readonly installed: typeof installedFragmentsSlot;
    readonly enabled: typeof enabledFragmentsSlot;
    /** The fragments whose client aspect is active. */
    readonly active: ReturnType<typeof activeFragmentsSlot>;
  };
  /** system.host: the host services in effect (`services`), and who provides each. */
  readonly host: Pick<SystemHost, "services" | "provider">;
}

/**
 * An application: its brand (as system.appearance's `branding` point takes it), its baseline
 * fragments (installed on first run; disableable, not removable) and its default layout.
 */
export interface ApplicationDefinition {
  readonly id: string;
  readonly brand: BrandData;
  readonly baseline: readonly string[];
  readonly layout: { readonly open: readonly string[] };
}

/** What the profile records of the application: its first run happened. */
export interface ApplicationRecord {
  readonly baseline: readonly string[];
}

/** The profile key of the application's record: `applications/<id>`. */
export const applicationRecordKey = (id: string) => `applications/${id}`;

declare global {
  interface Window {
    platform: Platform;
  }
}

export interface BootOptions {
  /**
   * Where the app's fragment archives are served: `<base>archives/<id>/...`. (`<base>fragments/<id>/`
   * is the fragments' server halves, statewalker/statewalker-root#259.)
   */
  readonly base: URL;
  /** The interface language at start (`navigator.language`); system.l10n's default otherwise. */
  readonly locale?: string;
  /** The user's profile; localStorage under `<application id>:` by default. */
  readonly profile?: ProfileStore;
  /**
   * The fragments' server halves, as the launch configuration runs them (statewalker-root#436):
   * the client API's `servers`. None: no server halves, the client halves keep their own state.
   */
  readonly servers?: ClientServersHost;
  /**
   * "Remove with data" for a fragment's server half: its DO storage deleted where the launch
   * configuration runs it. None: server halves keep their data (a server host's own concern).
   */
  readonly removeServerData?: (id: string) => Promise<void>;
  /**
   * Settles once fragment `id`'s server half runs, rejecting with why it cannot: a fragment with
   * a server half is activated only then. None: its client half does not wait.
   */
  readonly serverHalf?: (id: string) => Promise<void>;
  /**
   * Called once the kernel has installed the app's fragments, before their client aspects are
   * activated: what runs the server halves starts here (their activations wait for it).
   */
  readonly started?: (
    kernel: Kernel,
    system: { readonly secrets: FragmentSecrets; readonly profile: ProfileStore },
  ) => void;
  /**
   * The base URL of a fragment's home when the route table places it on another host
   * (statewalker-root#410): system.tasks publishes its tasks, and serves its commands, in the queue
   * there. Undefined: this host. Asked at each publish; `platform.tasks.rehome()` after a change.
   */
  readonly taskHome?: (fragment: string) => string | undefined;
  /**
   * The bindings the host offers its fragments (launch.json's `bindings`: a Node host's
   * `host-jobs`, statewalker-root#411). A fragment requiring another is refused, naming it.
   */
  readonly bindings?: readonly string[];
  /**
   * Why this host cannot upgrade or roll back `fragment` (statewalker/statewalker-root#262): one
   * that cannot run another version of its server half. Undefined: it can.
   */
  readonly upgradeRefusal?: (
    fragment: InstalledFragment,
    target?: UpgradeTarget,
  ) => string | undefined;
  /**
   * One migration of an upgrade of a fragment with a server half (statewalker-root#262), its new
   * archive swapped in: the server half made to run that archive where the launch configuration runs
   * it, which applies the tag's Durable Object class changes there, once, recording it with the
   * data. Rejects when the tag did not apply: the kernel then records the migration as failed.
   * None: such an upgrade is refused (the kernel runs no migration without a host to run it).
   */
  readonly migrateServerHalf?: (
    fragment: InstalledFragment,
    migration: ClassMigration,
  ) => Promise<void>;
  /**
   * The signals between the app's open tabs (statewalker/statewalker-platform#131): this tab
   * announces each upgrade or rollback it makes, once settled, and follows those of the others
   * (`kernel.follow`), so every tab runs the archive the profile records without a reload. None:
   * other tabs keep their version until reloaded.
   */
  readonly tabs?: TabSignals;
}

/** How long a tab keeps trying to follow while its kernel is busy in an activator. */
const FOLLOW_RETRY_MS = 30_000;

/**
 * Follow another tab's upgrade or rollback of `id`: the kernel brought to the archive the profile
 * records. The kernel refuses operations while one of its activators runs (one waiting for a server
 * half, say): the follow is tried again until it is idle. A fragment whose new archive does not
 * activate is left failed with the reason, as after an upgrade in this tab.
 */
async function followRecord(kernel: Kernel, id: string): Promise<void> {
  const until = Date.now() + FOLLOW_RETRY_MS;
  for (;;) {
    try {
      await kernel.follow(id);
      return;
    } catch (error) {
      const busy =
        error instanceof FragmentLifecycleError && /while an activator/.test(error.message);
      if (!busy || Date.now() > until) throw error;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
}

/** `load` run once, its promise shared. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => {
    loaded ??= load();
    return loaded;
  };
}

/**
 * `archives/index.json`: the fragments the app's catalog offers, and the later versions of each it
 * offers as upgrades (statewalker/statewalker-root#262), served at `archives/<id>@<version>/`.
 */
interface CatalogIndex {
  readonly fragments?: readonly string[];
  readonly upgrades?: Readonly<Record<string, readonly string[]>>;
}

/** Where the app serves its archives: the catalog's index, and the folder of each version. */
export interface ArchiveRoots {
  index(): Promise<CatalogIndex>;
  /** The folder of `id`'s archive at `version`: its own, else the catalog's (`archives/<id>/`). */
  rootOf(id: string, version?: string): Promise<URL>;
}

export function archiveRoots(base: URL): ArchiveRoots {
  let loaded: Promise<CatalogIndex> | undefined;
  const index = () => {
    loaded ??= fetch(new URL("archives/index.json", base))
      .then((response) => (response.ok ? (response.json() as Promise<CatalogIndex>) : {}))
      .catch(() => {
        loaded = undefined; // tried again next time
        return {};
      });
    return loaded;
  };
  return {
    index,
    async rootOf(id, version) {
      const versioned = version !== undefined && (await index()).upgrades?.[id]?.includes(version);
      return new URL(`archives/${versioned ? `${id}@${version}` : id}/`, base);
    },
  };
}

/** The folder of a fragment's aspect, relative to the page: its version's archive's. */
async function aspectUrl(
  roots: ArchiveRoots,
  fragment: InstalledFragment,
  aspect: "client",
): Promise<URL> {
  const dir = fragment.manifest.aspects[aspect]?.dir ?? aspect;
  return new URL(`${dir}/`, await roots.rootOf(fragment.id, fragment.manifest.version));
}

async function text(url: URL): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  return response.text();
}

/** A fragment's root files, as the kernel installs them: `fragment.jsonc` and its aspect files. */
async function fetchArchive(root: URL): Promise<FragmentFiles> {
  const manifest = await text(new URL("fragment.jsonc", root));
  const aspects = Object.keys(
    (parseJsonc(manifest).value as { aspects?: Record<string, unknown> })?.aspects ?? {},
  );
  const files: Record<string, string> = { "fragment.jsonc": manifest };
  for (const aspect of aspects) {
    const name = aspect === "server" ? "wrangler.jsonc" : `fragment.${aspect}.jsonc`;
    files[name] = await text(new URL(name, root));
  }
  return files;
}

/**
 * The client half of an app fragment: its prebuilt stylesheet (`<client dir>/index.css`) is
 * linked while the aspect is active, and the points it opens reach its code (the client API's
 * `points`). Its code loads lazily, through its extensions' references. A fragment with a server
 * half is active once that half runs (`serverHalf`): one that cannot load fails the activation,
 * with its reason, and a retry tries again.
 */
async function activateClient(
  roots: ArchiveRoots,
  fragment: InstalledFragment,
  context: ActivationContext,
  appPoints: AppPoints,
  serverHalf?: (id: string) => Promise<void>,
): Promise<() => void> {
  if (fragment.manifest.aspects.server && serverHalf) await serverHalf(fragment.id);
  const release = appPoints.attach(fragment.id, context.extensions);
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = new URL("index.css", await aspectUrl(roots, fragment, "client")).href;
  link.dataset.fragment = fragment.id;
  await new Promise<void>((done) => {
    link.onload = () => done();
    link.onerror = () => {
      link.remove(); // a fragment without CSS
      done();
    };
    document.head.append(link);
  });
  return () => {
    link.remove();
    release();
  };
}

/**
 * Activate the client aspect of every fragment that resolves after boot: one enabled again after
 * a disable, or installed and enabled later. Its extensions come back on resolve; activation links
 * its stylesheet. Returns the disposer.
 */
function activateWhenResolved(kernel: Kernel): () => void {
  let known = new Set(kernel.slots.getSnapshot(resolvedFragmentsSlot).keys());
  return kernel.slots.observe(resolvedFragmentsSlot, (resolved) => {
    const fresh = [...resolved.values()].filter((f) => !known.has(f.id));
    known = new Set(resolved.keys());
    for (const fragment of fresh) {
      for (const aspect of ["client", "agent"] as const) {
        if (!fragment.manifest.aspects[aspect]) continue;
        // Queued after the operation that resolved it; a fragment gone by then is refused, harmlessly.
        kernel.activate(aspect, fragment.id).catch((error: unknown) => {
          console.warn(`[shell] ${fragment.id} (${aspect}) not activated:`, error);
        });
      }
    }
  });
}

/**
 * Install the application's fragments. A fresh profile (no application record) gets the
 * baseline, enabled. Otherwise the fragments the profile records are installed again, enabled
 * as recorded, with any baseline fragment it lacks (one an update of the application added);
 * a recorded fragment no longer served is skipped and its record dropped. One recorded at another
 * version than the catalog serves (upgraded or rolled back, statewalker/statewalker-root#262) is
 * installed again from the archive the profile keeps (`archives`).
 * Returns whether this was the first run.
 */
async function installFragments(
  kernel: Kernel,
  profile: ProfileStore,
  roots: ArchiveRoots,
  archives: ArchiveStore,
  definition: ApplicationDefinition,
): Promise<boolean> {
  const key = applicationRecordKey(definition.id);
  const firstRun = (await profile.get(key)) === undefined;
  const recorded = firstRun
    ? []
    : profile
        .keys()
        .filter((k) => k.startsWith(fragmentRecordKey("")))
        .map((k) => k.slice(fragmentRecordKey("").length))
        // The core fragments ship with the shell; `start` installed them.
        .filter((id) => !isSystemId(id));
  const ids = [...new Set([...recorded, ...definition.baseline])];
  // The records before the installs rewrite them (installed, not enabled).
  const records = new Map<string, FragmentRecord | undefined>();
  for (const id of ids) {
    records.set(id, (await profile.get(fragmentRecordKey(id))) as FragmentRecord | undefined);
  }
  // A recorded fragment the application no longer serves is skipped and forgotten, so it cannot
  // stop every later boot; only a baseline fragment that cannot be fetched stops this one.
  const fetched = await Promise.allSettled(
    ids.map(async (id) => {
      const served = await fetchArchive(await roots.rootOf(id));
      const record = records.get(id);
      const version = (parseJsonc(served["fragment.jsonc"] ?? "").value as { version?: unknown })
        ?.version;
      if (!reinstallFromProfile(record, version, (await roots.index()).upgrades?.[id] ?? []))
        return served;
      return (await archives.get((record as FragmentRecord).archive)) ?? served;
    }),
  );
  const toInstall: FragmentFiles[] = [];
  for (const [i, result] of fetched.entries()) {
    const id = ids[i] as string;
    if (result.status === "fulfilled") {
      // Another tab upgraded or rolled it back while the archives were fetched
      // (statewalker/statewalker-platform#131): the archive its record now names, so this install
      // does not write the older one back over it.
      const now = (await profile.get(fragmentRecordKey(id))) as FragmentRecord | undefined;
      const before = records.get(id);
      const changed =
        now !== undefined && before !== undefined && now.archive !== before.archive
          ? await archives.get(now.archive)
          : undefined;
      if (changed) records.set(id, now);
      toInstall.push(changed ?? result.value);
    } else if (definition.baseline.includes(id)) throw result.reason;
    else {
      console.warn(`[shell] ${id} is no longer served; its record is dropped:`, result.reason);
      await profile.delete(fragmentRecordKey(id));
    }
  }
  for (const fragment of await kernel.install(toInstall)) {
    if (records.get(fragment.id)?.enabled !== false) await kernel.enable(fragment.id);
  }
  if (firstRun) {
    await profile.set(key, { baseline: definition.baseline } satisfies ApplicationRecord);
  }
  return firstRun;
}

/**
 * The application's default layout as the workbench's (the host's `layouts`, before the `layouts`
 * point's): the views it opens, in the centre, in every device mode.
 */
export function applicationLayouts(definition: ApplicationDefinition): LayoutContribution[] {
  return [{ zones: { center: [...definition.layout.open] } }];
}

/**
 * system.tasks' queue in its fragment DO, through its server half (`POST fragments/system.tasks/queue`
 * with one operation, `{ value }` or `{ error }` back).
 */
function tasksStore(servers: ClientServersHost, home?: string) {
  const url = new URL(`fragments/${SYSTEM_TASKS_ID}/queue`, home ?? servers.base).href;
  return remoteQueueStore(async (operation: QueueOperation) => {
    await servers.ready();
    let response: Response;
    try {
      response = await servers.fetch(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(operation),
        }),
      );
    } catch (error) {
      // No answer at all: the host is unreachable, and nothing was queued there.
      throw queueErrorFromData({
        error: `system.tasks at ${home ?? "this host"} is unreachable: ${(error as Error)?.message ?? error}`,
        code: "EHOSTUNREACH",
      });
    }
    const body = (await response.json().catch(() => ({}))) as {
      value?: unknown;
      error?: string;
      code?: string;
    };
    if (!response.ok)
      throw queueErrorFromData({
        error: body.error ?? `system.tasks' server half answered ${response.status}`,
        ...(body.code ? { code: body.code } : {}),
      });
    return body.value;
  });
}

/**
 * The app's installable archives: `archives/index.json`, each fetched as the boot fetches it, and
 * the later versions it offers as upgrades.
 */
function archiveCatalog(roots: ArchiveRoots): FragmentCatalog {
  return {
    async list() {
      return (await roots.index()).fragments ?? [];
    },
    async versions(id) {
      return (await roots.index()).upgrades?.[id] ?? [];
    },
    async load(id, version) {
      try {
        if (version !== undefined && !(await roots.index()).upgrades?.[id]?.includes(version)) {
          // The catalog's own archive, when it is that version.
          const files = await fetchArchive(await roots.rootOf(id));
          const own = (parseJsonc(files["fragment.jsonc"] ?? "").value as { version?: unknown })
            ?.version;
          return own === version ? { files, source: (await roots.rootOf(id)).href } : undefined;
        }
        const root = await roots.rootOf(id, version);
        return { files: await fetchArchive(root), source: root.href };
      } catch {
        return undefined;
      }
    },
  };
}

export async function boot({
  base,
  locale,
  profile,
  servers,
  removeServerData,
  serverHalf,
  started,
  taskHome,
  bindings,
  upgradeRefusal,
  migrateServerHalf,
  tabs,
}: BootOptions): Promise<Platform> {
  const definition: ApplicationDefinition = application;
  const system = createSystemProfile({
    ...(profile ? {} : { storage: localStorage, prefix: `${definition.id}:` }),
    vault: {
      // A key remembered on this device: non-extractable, in IndexedDB, per application.
      keys: createIndexedDbKeyStore(`${definition.id}:vault`),
      authenticator: createWebAuthnPasskeys({ rpName: definition.brand.name }),
      passkeyName: `${definition.brand.name} vault`,
    },
  });
  // Locked, unlocked by a key remembered on this device, absent, or unreadable (and left alone).
  await system.vault.load();
  const userProfile = profile ?? system.store;
  const appearance = createSystemAppearance({ brand: definition.brand });
  // One slot bus for the kernel and system.security, whose approvals system.agents follows.
  const slots = new Slots();
  // Peers and agents call through the gate: their capabilities, the user's policy. Nobody answers
  // approvals in this shell yet, so a call the policy asks about is refused.
  const security = createSystemSecurity({ slots, attended: false });
  const commands = createSystemCommands({ gate: security.gate });
  // The interface language: the browser's at start, switched live by the user.
  const l10n = createSystemL10n({ ...(locale ? { locale } : {}) });
  const workbench = createSystemWorkbench({
    commands: commands.bus,
    // Every label of the chrome is read through system.l10n, in the interface language.
    l10n: l10n.l10n,
    // The device mode of the window's width from the start: before React renders, the URL state
    // (bindLayoutToUrl) already edits, and so saves, the current mode's layout.
    mode: deviceModeOf(window.innerWidth),
    profile: userProfile,
    layouts: applicationLayouts(definition),
    describe: (view) => agents.describeView(view),
  });
  // Agent sessions (the fake model), approvals raised over any view; the user may turn it off.
  const agents = createSystemAgents({
    commands: commands.bus,
    security,
    slots,
    dialogs: workbench.workbench.dialogs,
    notifications: workbench.workbench.notifications,
    ...(locale ? { locale } : {}),
  });
  // Agents' surfaces ask before an event runs a command; until system.security answers, nothing
  // is approved (fail-closed).
  const a2ui = createSystemA2ui({ commands: commands.bus });
  // The browser's clipboard, file picker and URL hash, until a fragment contributes its own.
  const host = createSystemHost({ defaults: createBrowserHostServices() });
  // Every fragment's settings page, its values in the profile (`settings/<fragment-id>`).
  // Their labels in the interface language, through system.l10n.
  // Each fragment's declared secrets show there too, entered into the vault (statewalker-root#265).
  const settings = createSystemSettings({
    profile: userProfile,
    l10n: l10n.l10n,
    secrets: system.secrets,
  });
  /** Core fragments' client modules: what their own references (`./index.js`) resolve to. */
  const coreModules: Record<string, () => Promise<Record<string, unknown>>> = {
    [SYSTEM_WORKBENCH_ID]: async () => workbench.module,
    // The vault view is React: its module loads with the view, bound to the vault.
    [SYSTEM_PROFILE_ID]: once(async () => {
      const client = await import("@statewalker/system.profile/client");
      return client.vaultModule(system.vault);
    }),
    // The settings view is React: its module loads with the view, bound to the model.
    [SYSTEM_SETTINGS_ID]: once(async () => {
      const client = await import("@statewalker/system.settings/client");
      return client.settingsModule(settings.settings);
    }),
    // The manager view is React: its module loads with the view, bound to the manager.
    [SYSTEM_FRAGMENTS_ID]: once(async () => {
      const client = await import("@statewalker/system.fragments/client");
      return client.fragmentsModule(fragments);
    }),
  };
  // system.tasks, with its queue in its fragment DO: only where server halves run (with none,
  // tasks would have nowhere to wait, so the platform has no queue).
  let tasks: SystemTasks | undefined;
  /** The points app fragments open, for their client code (the client API's `points`). */
  const appPoints = createAppPoints();
  /** Where each archive is served, by version (statewalker-root#262). */
  const roots = archiveRoots(base);
  // Every archive installed, upgraded to or rolled back to, kept in the profile: the next start
  // installs again the version the profile records, and can still roll it back.
  const archives = createProfileArchiveStore(userProfile);
  const kernel = createKernel({
    platform: { version: platform.version, bindings: [...(bindings ?? [])] },
    slots,
    core: [
      systemProfileArchive,
      systemCommandsArchive,
      systemSecurityArchive,
      systemAgentsArchive,
      systemWorkbenchArchive,
      systemA2uiArchive,
      systemAppearanceArchive,
      systemHostArchive,
      systemSettingsArchive,
      systemL10nArchive,
      systemFragmentsArchive,
      ...(servers ? [systemTasksArchive] : []),
    ],
    profile: userProfile,
    archives,
    baseline: definition.baseline,
    // A migration of an upgrade (statewalker-root#262), with the new archive swapped in: its server
    // half is made to run that archive where it runs, which applies the tag's Durable Object class
    // changes once, recording it with the data (CellB, from 0.21.0). The kernel records the tag in
    // the profile once that has settled. A fragment without a server half has nothing to migrate.
    ...(migrateServerHalf
      ? {
          migrate: async (fragment: InstalledFragment, migration: ClassMigration) => {
            if (fragment.manifest.aspects.server) await migrateServerHalf(fragment, migration);
          },
        }
      : {}),
    onError: (id, aspect, error) => console.error(`[kernel] ${id} (${aspect}):`, error),
    // An upgrade or a rollback settled here: the other tabs follow the record it wrote (#131).
    ...(tabs
      ? { onArchiveChange: (id: string) => tabs.announce(FRAGMENT_ARCHIVE_TOPIC, { id }) }
      : {}),
    // "Remove with data": the fragment's settings values leave the profile. A plain removal
    // keeps them, so a reinstall finds them.
    removeData: async (fragment) => {
      settings.removeData(fragment.id);
      // Its secrets leave the vault too (an unlocked one; a locked vault keeps them).
      await system.secrets.removeData(fragment.id);
      if (fragment.manifest.aspects.server) await removeServerData?.(fragment.id);
    },
    resolvers: {
      // A client module export, from the fragment's client folder.
      module: async (ref, { contributor }) => {
        if (contributor.id === SYSTEM_TASKS_ID && tasks)
          return tasks.module[ref.export ?? "default"];
        const core = coreModules[contributor.id];
        if (core) return (await core())[ref.export ?? "default"];
        const folder = (await aspectUrl(roots, contributor, "client")).href;
        const url = new URL(ref.module, folder).href;
        // The kernel refuses references that are not paths inside the aspect folder; the shell
        // loads nothing from anywhere else whatever reaches it (an archive is not this origin's).
        if (!url.startsWith(folder) || !url.startsWith(new URL("archives/", base).href))
          throw new Error(
            `${contributor.id}: "${ref.module}" is not a module of its client folder`,
          );
        const module = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
        return module[ref.export ?? "default"];
      },
      command: (ref) => (input: unknown) => commands.bus.call(ref.command, input),
    },
    activators: {
      client: (fragment, context) => {
        if (fragment.id === SYSTEM_PROFILE_ID) return system.activate(context);
        if (fragment.id === SYSTEM_COMMANDS_ID) return commands.activate(context);
        if (fragment.id === SYSTEM_SECURITY_ID) return security.activate(context);
        if (fragment.id === SYSTEM_AGENTS_ID) return agents.activate(context);
        if (fragment.id === SYSTEM_WORKBENCH_ID) return workbench.activate(context);
        if (fragment.id === SYSTEM_A2UI_ID) return a2ui.activate(context);
        if (fragment.id === SYSTEM_APPEARANCE_ID) return appearance.activate(context);
        if (fragment.id === SYSTEM_HOST_ID) return host.activate(context);
        if (fragment.id === SYSTEM_SETTINGS_ID) return settings.activate(context);
        if (fragment.id === SYSTEM_L10N_ID) return l10n.activate(context);
        // Its view is all it brings; the stylesheet is the shell's (main.tsx).
        if (fragment.id === SYSTEM_FRAGMENTS_ID) return () => {};
        if (fragment.id === SYSTEM_TASKS_ID && tasks) return tasks.activate(context);
        return activateClient(roots, fragment, context, appPoints, serverHalf);
      },
      agent: (fragment, context) =>
        fragment.id === SYSTEM_AGENTS_ID ? agents.activateAgent(context) : undefined,
    },
  });
  // Another tab's upgrade or rollback, its record written: this tab's kernel follows it. Heard from
  // the start, but followed only once the app's fragments are installed: then every fragment
  // installed at another archive than its record names is followed too, which covers a signal
  // heard, or missed, while this tab booted.
  let appInstalled!: () => void;
  const installed = new Promise<void>((resolve) => {
    appInstalled = resolve;
  });
  const follow = (id: string) =>
    followRecord(kernel, id).catch((error: unknown) => {
      console.error(`[shell] ${id} did not follow another tab's upgrade or rollback:`, error);
    });
  tabs?.listen(FRAGMENT_ARCHIVE_TOPIC, ({ id }) => {
    if (id) void installed.then(() => follow(id));
  });
  installClient({
    commands: commands.bus,
    dialogs: workbench.workbench.dialogs,
    notifications: workbench.workbench.notifications,
    host: host.services,
    settings: settings.settings,
    l10n: l10n.l10n,
    agents: agents.agents,
    ...(servers ? { servers } : {}),
    points: appPoints.points,
  });
  if (servers)
    tasks = createSystemTasks({
      commands: commands.bus,
      callAs: commands.callAs,
      slots: kernel.slots,
      store: tasksStore(servers),
      ...(taskHome
        ? {
            // The queue on each fragment's home, one store per host.
            storeOf: (() => {
              const homes = new Map<string, QueueStore>();
              return (fragment: string) => {
                const home = taskHome(fragment);
                if (home === undefined) return undefined;
                let store = homes.get(home);
                if (!store) {
                  store = tasksStore(servers, home);
                  homes.set(home, store);
                }
                return store;
              };
            })(),
          }
        : {}),
      // The runners are this page's: a lease outlives a closed or reloaded page by at most 10 s,
      // then the task runs again (at least once; handlers deduplicate by the task's id).
      leaseMs: 10_000,
      onError: (error) => console.warn("[system.tasks]", error),
    });
  const fragments = createFragmentManager({
    kernel,
    platform: { version: platform.version, bindings: [...(bindings ?? [])] },
    catalog: archiveCatalog(roots),
    ...(upgradeRefusal ? { upgradeRefusal } : {}),
  });
  installA2ui(a2ui.a2ui);
  await kernel.start();

  const firstRun = await installFragments(kernel, userProfile, roots, archives, definition);
  appInstalled();
  if (tabs)
    for (const fragment of kernel.slots.getSnapshot(installedFragmentsSlot).values()) {
      const record = (await userProfile.get(fragmentRecordKey(fragment.id))) as
        | FragmentRecord
        | undefined;
      if (record && record.archive !== fragment.archive) await follow(fragment.id);
    }
  started?.(kernel, { secrets: system.secrets, profile: userProfile });
  await kernel.activate("client");
  await kernel.activate("agent");
  activateWhenResolved(kernel);
  const endpoints = createCommandEndpoints({
    bus: commands.bus,
    mayCall: security.mayCall,
    // The index lists the enabled fragments (filtered to those the caller may call).
    fragments: () =>
      [...kernel.slots.getSnapshot(enabledFragmentsSlot).values()].map(({ manifest }) => ({
        id: manifest.id,
        version: manifest.version,
        ...(manifest.name !== undefined ? { name: manifest.name } : {}),
        ...(manifest.description !== undefined ? { description: manifest.description } : {}),
      })),
    server: { name: definition.id, version: platform.version },
  });
  return {
    kernel,
    commands: commands.bus,
    workbench: workbench.workbench,
    a2ui: a2ui.a2ui,
    profile: userProfile,
    vault: system.vault,
    secrets: system.secrets,
    host: { services: host.services, provider: host.provider },
    appearance: appearance.appearance,
    settings: settings.settings,
    l10n: l10n.l10n,
    fragments,
    agents: agents.agents,
    ...(tasks ? { tasks } : {}),
    security: {
      issue: security.issue,
      revoke: security.revoke,
      policy: security.policy,
      setPolicy: security.setPolicy,
      mayCall: security.mayCall,
    },
    endpoints,
    application: definition,
    firstRun,
    slots: {
      installed: installedFragmentsSlot,
      enabled: enabledFragmentsSlot,
      active: activeFragmentsSlot("client"),
    },
  };
}
