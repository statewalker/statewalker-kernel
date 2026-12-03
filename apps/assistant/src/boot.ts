// The assistant's boot: the kernel with its core fragments (system.profile, the user's profile in
// localStorage, with its vault; system.commands, its bus gated by system.security; system.security,
// attended, so an Ask waits for the user; system.agents, its sessions on the fake model, or on the
// provider through the model proxy once the user stored its key in the vault, raising approvals as
// the workbench's dialog and notification, and ask-user's questions as A2UI surfaces, its agent
// aspect loading the fragments' agent plugins, and views describing themselves to agents only when
// asked (get-context); system.fragments, the fragment manager with its consent screen;
// system.workbench; system.a2ui; system.appearance; system.host; system.l10n; system.settings,
// where the user enters fragments' secrets; system.tasks where server halves run), the client
// API (with `agents`) installed, and the app's fragments (application.json's baseline on a fresh
// profile, the profile's records afterwards) installed, enabled and activated. React-free; main.tsx
// renders the result. apps/notes' boot (../../notes/src/boot.ts) is the full one this trims.
import { type ClientServersHost, installClient } from "@statewalker/client.core";
import {
  type ActivationContext,
  activeFragmentsSlot,
  createKernel,
  enabledFragmentsSlot,
  type FragmentFiles,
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
  type AgentModel,
  type Agents,
  createFakeModel,
  createProxyModel,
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
  createSystemCommands,
  SYSTEM_COMMANDS_ID,
  systemCommandsArchive,
} from "@statewalker/system.commands";
import {
  createFragmentManager,
  FRAGMENTS_VIEW,
  type FragmentCatalog,
  type FragmentManager,
  SYSTEM_FRAGMENTS_ID,
  systemFragmentsArchive,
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
  queueErrorFromData,
  remoteQueueStore,
  SYSTEM_TASKS_ID,
  type SystemTasks,
  systemTasksArchive,
} from "@statewalker/system.tasks";
import {
  createSystemWorkbench,
  deviceModeOf,
  SYSTEM_WORKBENCH_ID,
  systemWorkbenchArchive,
  type Workbench,
} from "@statewalker/system.workbench";
import application from "../application.json" with { type: "json" };
import platform from "../platform.json" with { type: "json" };

/** What the shell runs: also `window.platform`, for tests and the console. */
export interface Platform {
  readonly kernel: Kernel;
  readonly commands: CommandBus;
  readonly workbench: Workbench;
  readonly a2ui: A2ui;
  readonly profile: ProfileStore;
  readonly vault: Vault;
  readonly secrets: FragmentSecrets;
  readonly appearance: Appearance;
  readonly l10n: L10n;
  /**
   * system.security: the user's Allow/Ask/Block policy (`setPolicy`, in memory until the profile
   * stores it), the approvals waiting (`approvals()`) and their answers. On `window.platform` like
   * the rest, for tests and the console: page code has the origin's authority anyway (statewalker-root
   * ADR 2026-11-19-code-kinds-and-trust).
   */
  readonly security: SystemSecurity;
  /** system.agents: the agent sessions (`start()`, `sessions()`), their tools, plugins and events. */
  readonly agents: Agents;
  /** system.settings: fragments' settings and declared secrets (the model proxy's key). */
  readonly settings: Settings;
  /**
   * system.fragments: the app's fragments installed with the user's consent (an agent's proposal
   * too), and the platform's optional system.agents turned off and on.
   */
  readonly fragments: FragmentManager;
  readonly tasks?: SystemTasks;
  readonly application: ApplicationDefinition;
  readonly firstRun: boolean;
  readonly slots: {
    readonly installed: typeof installedFragmentsSlot;
    readonly enabled: typeof enabledFragmentsSlot;
    readonly active: ReturnType<typeof activeFragmentsSlot>;
  };
  readonly host: Pick<SystemHost, "services" | "provider">;
}

/** An application: its brand, its baseline fragments and its default layout. */
export interface ApplicationDefinition {
  readonly id: string;
  readonly brand: BrandData;
  readonly baseline: readonly string[];
  readonly layout: { readonly open: readonly string[] };
}

declare global {
  interface Window {
    platform: Platform;
  }
}

export interface BootOptions {
  /** Where the app's fragment archives are served: `<base>archives/<id>/...`. */
  readonly base: URL;
  readonly locale?: string;
  /** The fragments' server halves, as the launch configuration runs them; none without. */
  readonly servers?: ClientServersHost;
  /** Settles once fragment `id`'s server half runs; a fragment with one is activated only then. */
  readonly serverHalf?: (id: string) => Promise<void>;
  /** Called once the kernel has installed the app's fragments, before client activation. */
  readonly started?: (kernel: Kernel, system: { readonly secrets: FragmentSecrets }) => void;
  readonly bindings?: readonly string[];
  /**
   * How to reach the model proxy (model-proxy's server half), where the host gives server halves
   * their secrets from the vault (the launch configuration `browser`). With it, a session's step
   * goes through the proxy while the provider's key and endpoint are set; without, every session
   * runs on the fake model.
   */
  readonly modelProxy?: (request: Request) => Promise<Response>;
}

/** The fragment whose server half is the model proxy (statewalker-root#272). */
export const MODEL_PROXY_ID = "org.statewalker.model-proxy";
/** The secrets it declares: the provider's key and endpoint, given to its server half alone. */
const MODEL_PROXY_SECRETS = ["MODEL_API_KEY", "MODEL_ENDPOINT"];

/**
 * The model of the assistant's sessions: each step goes to the model proxy while the provider's
 * key and endpoint are set in the vault, else to the fake model. The choice reads only whether
 * they are set, never a value; the proxy model carries no credential (statewalker-root#272).
 */
function assistantModel(secrets: FragmentSecrets, proxy: AgentModel | undefined): AgentModel {
  const fake = createFakeModel();
  const providerSet = async () => {
    if (!proxy) return false;
    await secrets.settled();
    const entry = secrets.state().fragments.find((f) => f.fragment === MODEL_PROXY_ID);
    return MODEL_PROXY_SECRETS.every(
      (name) => entry?.secrets.find((s) => s.name === name)?.set === true,
    );
  };
  return {
    id: proxy ? "proxy, else fake" : fake.id,
    async next(request) {
      return (proxy && (await providerSet()) ? proxy : fake).next(request);
    },
  };
}

/** `load` run once, its promise shared. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => {
    loaded ??= load();
    return loaded;
  };
}

function aspectUrl(base: URL, fragment: InstalledFragment): URL {
  const dir = fragment.manifest.aspects.client?.dir ?? "client";
  return new URL(`archives/${fragment.id}/${dir}/`, base);
}

async function text(url: URL): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  return response.text();
}

/** A fragment's root files, as the kernel installs them: `fragment.jsonc` and its aspect files. */
async function fetchArchive(base: URL, id: string): Promise<FragmentFiles> {
  const root = new URL(`archives/${id}/`, base);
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

/** An app fragment's client half: its prebuilt stylesheet, linked while the aspect is active. */
async function activateClient(
  base: URL,
  fragment: InstalledFragment,
  _context: ActivationContext,
  serverHalf?: (id: string) => Promise<void>,
): Promise<() => void> {
  if (fragment.manifest.aspects.server && serverHalf) await serverHalf(fragment.id);
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = new URL("index.css", aspectUrl(base, fragment)).href;
  link.dataset.fragment = fragment.id;
  await new Promise<void>((done) => {
    link.onload = () => done();
    link.onerror = () => {
      link.remove();
      done();
    };
    document.head.append(link);
  });
  return () => link.remove();
}

/**
 * Activate the client and agent aspects of every fragment that resolves after boot (installed or
 * enabled again): an installed fragment's agent plugin reaches the sessions this way.
 */
function activateWhenResolved(kernel: Kernel): () => void {
  let known = new Set(kernel.slots.getSnapshot(resolvedFragmentsSlot).keys());
  return kernel.slots.observe(resolvedFragmentsSlot, (resolved) => {
    const fresh = [...resolved.values()].filter((f) => !known.has(f.id));
    known = new Set(resolved.keys());
    for (const fragment of fresh) {
      for (const aspect of ["client", "agent"] as const) {
        if (!fragment.manifest.aspects[aspect]) continue;
        kernel.activate(aspect, fragment.id).catch((error: unknown) => {
          console.warn(`[shell] ${fragment.id} (${aspect}) not activated:`, error);
        });
      }
    }
  });
}

/** The app's installable archives: `archives/index.json`, each fetched as the boot fetches it. */
function archiveCatalog(base: URL): FragmentCatalog {
  return {
    async list() {
      const response = await fetch(new URL("archives/index.json", base));
      if (!response.ok) return [];
      return ((await response.json()) as { fragments?: string[] }).fragments ?? [];
    },
    async load(id) {
      try {
        return {
          files: await fetchArchive(base, id),
          source: new URL(`archives/${id}/`, base).href,
        };
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Install the application's fragments: the baseline on a fresh profile, else what the profile
 * records (enabled as recorded) and any baseline fragment it lacks. Returns whether this was the
 * first run.
 */
async function installFragments(
  kernel: Kernel,
  profile: ProfileStore,
  base: URL,
  definition: ApplicationDefinition,
): Promise<boolean> {
  const key = `applications/${definition.id}`;
  const firstRun = (await profile.get(key)) === undefined;
  const recorded = firstRun
    ? []
    : profile
        .keys()
        .filter((k) => k.startsWith(fragmentRecordKey("")))
        .map((k) => k.slice(fragmentRecordKey("").length))
        .filter((id) => !isSystemId(id));
  const ids = [...new Set([...recorded, ...definition.baseline])];
  const records = new Map<string, FragmentRecord | undefined>();
  for (const id of ids) {
    records.set(id, (await profile.get(fragmentRecordKey(id))) as FragmentRecord | undefined);
  }
  const fetched = await Promise.allSettled(ids.map((id) => fetchArchive(base, id)));
  const archives: FragmentFiles[] = [];
  for (const [i, result] of fetched.entries()) {
    const id = ids[i] as string;
    if (result.status === "fulfilled") archives.push(result.value);
    else if (definition.baseline.includes(id)) throw result.reason;
    else await profile.delete(fragmentRecordKey(id));
  }
  for (const fragment of await kernel.install(archives)) {
    if (records.get(fragment.id)?.enabled !== false) await kernel.enable(fragment.id);
  }
  if (firstRun) await profile.set(key, { baseline: definition.baseline });
  return firstRun;
}

/** system.tasks' queue in its fragment DO, through its server half. */
function tasksStore(servers: ClientServersHost) {
  const url = new URL(`fragments/${SYSTEM_TASKS_ID}/queue`, servers.base).href;
  return remoteQueueStore(async (operation: QueueOperation) => {
    await servers.ready();
    const response = await servers.fetch(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(operation),
      }),
    );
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

export async function boot({
  base,
  locale,
  servers,
  serverHalf,
  started,
  bindings,
  modelProxy,
}: BootOptions): Promise<Platform> {
  const definition: ApplicationDefinition = application;
  const system = createSystemProfile({
    storage: localStorage,
    prefix: `${definition.id}:`,
    vault: {
      keys: createIndexedDbKeyStore(`${definition.id}:vault`),
      authenticator: createWebAuthnPasskeys({ rpName: definition.brand.name }),
      passkeyName: `${definition.brand.name} vault`,
    },
  });
  await system.vault.load();
  const profile = system.store;
  const appearance = createSystemAppearance({ brand: definition.brand });
  // One slot bus for the kernel and system.security, whose approvals system.agents follows.
  const slots = new Slots();
  // The user is here to answer: an Ask waits for the answer instead of being refused.
  const security = createSystemSecurity({ slots, attended: true });
  const commands = createSystemCommands({ gate: security.gate });
  const l10n = createSystemL10n({ ...(locale ? { locale } : {}) });
  const workbench = createSystemWorkbench({
    commands: commands.bus,
    l10n: l10n.l10n,
    mode: deviceModeOf(window.innerWidth),
    profile,
    layouts: [{ zones: { center: [...definition.layout.open] } }],
    // What views tell agents about themselves (system.agents' agent-context), read only when an
    // agent calls system.workbench/get-context.
    describe: (view) => agents.describeView(view),
  });
  const a2ui = createSystemA2ui({ commands: commands.bus });
  // Agent sessions on the fake model (the default), their tool calls through the gate, approvals
  // raised from any view as the workbench's dialog and notification, and ask-user's questions
  // placed as system.a2ui surfaces (the agent's), shown over any view (src/questions.tsx).
  // A session's model: the provider through the model proxy once its key is in the vault (the
  // proxy adds the key; the session never holds it), else the fake one.
  const agents = createSystemAgents({
    model: assistantModel(
      system.secrets,
      modelProxy
        ? createProxyModel({
            url: new URL(`fragments/${MODEL_PROXY_ID}/next`, base).href,
            fetch: modelProxy,
          })
        : undefined,
    ),
    commands: commands.bus,
    security,
    slots,
    dialogs: workbench.workbench.dialogs,
    notifications: workbench.workbench.notifications,
    surfaces: a2ui.a2ui,
    ...(locale ? { locale } : {}),
  });
  const host = createSystemHost({ defaults: createBrowserHostServices() });
  // Fragments' settings and their declared secrets (the model proxy's key), entered into the vault.
  const settings = createSystemSettings({
    profile,
    l10n: l10n.l10n,
    secrets: system.secrets,
  });
  // The manager view is React: its module loads with the view (or an agent's proposal).
  let fragments: FragmentManager | undefined;
  const coreModules: Record<string, () => Promise<Record<string, unknown>>> = {
    [SYSTEM_WORKBENCH_ID]: async () => workbench.module,
    [SYSTEM_FRAGMENTS_ID]: once(async () => {
      const client = await import("@statewalker/system.fragments/client");
      return client.fragmentsModule(fragments as FragmentManager, {
        open: () => workbench.workbench.open(FRAGMENTS_VIEW),
      });
    }),
    // system.agents' commands (ask-user) run in this process.
    [SYSTEM_AGENTS_ID]: async () => agents.module as unknown as Record<string, unknown>,
    [SYSTEM_PROFILE_ID]: once(async () => {
      const client = await import("@statewalker/system.profile/client");
      return client.vaultModule(system.vault);
    }),
    [SYSTEM_SETTINGS_ID]: once(async () => {
      const client = await import("@statewalker/system.settings/client");
      return client.settingsModule(settings.settings);
    }),
  };
  let tasks: SystemTasks | undefined;
  const kernel = createKernel({
    platform: { version: platform.version, bindings: [...(bindings ?? [])] },
    slots,
    core: [
      systemProfileArchive,
      systemCommandsArchive,
      systemSecurityArchive,
      systemAgentsArchive,
      systemFragmentsArchive,
      systemWorkbenchArchive,
      systemA2uiArchive,
      systemAppearanceArchive,
      systemHostArchive,
      systemL10nArchive,
      systemSettingsArchive,
      ...(servers ? [systemTasksArchive] : []),
    ],
    profile,
    baseline: definition.baseline,
    onError: (id, aspect, error) => console.error(`[kernel] ${id} (${aspect}):`, error),
    removeData: async (fragment) => {
      settings.removeData(fragment.id);
      await system.secrets.removeData(fragment.id);
    },
    resolvers: {
      module: async (ref, { contributor }) => {
        if (contributor.id === SYSTEM_TASKS_ID && tasks)
          return tasks.module[ref.export ?? "default"];
        const core = coreModules[contributor.id];
        if (core) return (await core())[ref.export ?? "default"];
        const folder = aspectUrl(base, contributor).href;
        const url = new URL(ref.module, folder).href;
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
        if (fragment.id === SYSTEM_L10N_ID) return l10n.activate(context);
        if (fragment.id === SYSTEM_SETTINGS_ID) return settings.activate(context);
        if (fragment.id === SYSTEM_TASKS_ID && tasks) return tasks.activate(context);
        return activateClient(base, fragment, context, serverHalf);
      },
      // The agent aspect: system.agents follows the agent-plugins point; a fragment's own agent
      // aspect is data (its plugins), with no code to run.
      agent: (fragment, context) =>
        fragment.id === SYSTEM_AGENTS_ID ? agents.activateAgent(context) : undefined,
    },
  });
  installClient({
    commands: commands.bus,
    dialogs: workbench.workbench.dialogs,
    notifications: workbench.workbench.notifications,
    host: host.services,
    l10n: l10n.l10n,
    settings: settings.settings,
    agents: agents.agents,
    ...(servers ? { servers } : {}),
  });
  if (servers)
    tasks = createSystemTasks({
      commands: commands.bus,
      callAs: commands.callAs,
      slots: kernel.slots,
      store: tasksStore(servers),
      leaseMs: 10_000,
      onError: (error) => console.warn("[system.tasks]", error),
    });
  fragments = createFragmentManager({
    kernel,
    platform: { version: platform.version, bindings: [...(bindings ?? [])] },
    catalog: archiveCatalog(base),
  });
  installA2ui(a2ui.a2ui);
  await kernel.start();

  const firstRun = await installFragments(kernel, profile, base, definition);
  started?.(kernel, { secrets: system.secrets });
  await kernel.activate("client");
  await kernel.activate("agent");
  activateWhenResolved(kernel);
  return {
    kernel,
    commands: commands.bus,
    workbench: workbench.workbench,
    a2ui: a2ui.a2ui,
    profile,
    vault: system.vault,
    secrets: system.secrets,
    appearance: appearance.appearance,
    l10n: l10n.l10n,
    security,
    agents: agents.agents,
    settings: settings.settings,
    fragments,
    ...(tasks ? { tasks } : {}),
    application: definition,
    firstRun,
    slots: {
      installed: installedFragmentsSlot,
      enabled: enabledFragmentsSlot,
      active: activeFragmentsSlot("client"),
    },
    host: { services: host.services, provider: host.provider },
  };
}
