// The sandbox demo's shell: the kernel with system.profile (the user's profile and the secrets
// vault), system.commands gated by system.security, and the app's notebook fragment; one sandbox,
// an iframe on a random origin with its broker; and the page around them: the sandbox's grant
// (empty until the user grants something, shown at all times), a script editor and its output.
// Plain DOM: the shell renders four panels and needs no workbench.
import {
  createKernel,
  type FragmentFiles,
  installedFragmentsSlot,
  isSystemId,
  parseJsonc,
} from "@statewalker/kernel.core";
import { Slots } from "@statewalker/shared-slots";
import {
  type CommandBus,
  createSystemCommands,
  SYSTEM_COMMANDS_ID,
  systemCommandsArchive,
} from "@statewalker/system.commands";
import {
  createIndexedDbKeyStore,
  createSystemProfile,
  SYSTEM_PROFILE_ID,
  systemProfileArchive,
  type Vault,
} from "@statewalker/system.profile";
import {
  createSystemSecurity,
  SYSTEM_SECURITY_ID,
  systemSecurityArchive,
} from "@statewalker/system.security";
import { writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { createSandboxBroker, type SandboxBroker, type SandboxGrant } from "./broker.js";
import { openSandboxFrame, type SandboxFrame } from "./frame.js";
import { sandboxOrigin } from "./origin.js";

const APPLICATION = "org.statewalker.apps.sandbox";
const PLATFORM_VERSION = "0.1.0";
const FRAGMENTS = ["org.statewalker.notebook"];
/** The workspace folders the user can grant. */
const FOLDERS = ["/projects/demo", "/private"];

const EXAMPLE = `// A Worker module, run in the sandbox's own CellB runtime.
// env.BROKER reaches the system, within the grant shown beside.
export default {
  async fetch(request, env) {
    const attempt = async (f) => {
      try { return { ok: await f() }; } catch (e) { return { refused: e.code ?? e.name, message: e.message }; }
    };
    return Response.json({
      origin: self.origin,
      notes: await attempt(() => env.BROKER.call("org.statewalker.notebook/list-notes", {})),
      file: await attempt(() => env.BROKER.readFile("hello.txt")),
      network: await attempt(async () => (await fetch(location.origin + "/sandbox/index.html")).status),
    });
  },
};
`;

/** What the page runs: also `window.sandboxApp`, for tests and the console. */
export interface SandboxApp {
  readonly bus: CommandBus;
  /** The user's vault (system.profile): the sandbox never reaches it. */
  readonly vault: Vault;
  /** The broker of the page's sandbox: its grant, set by the user. */
  readonly broker: SandboxBroker;
  readonly sandbox: SandboxFrame;
  /** The ids of the installed fragments. */
  installed(): string[];
}

declare global {
  interface Window {
    sandboxApp: SandboxApp;
  }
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
  for (const aspect of aspects)
    files[`fragment.${aspect}.jsonc`] = await text(new URL(`fragment.${aspect}.jsonc`, root));
  return files;
}

/** The user's workspace: the folders a sandbox may be granted one of. */
async function workspace() {
  const files = new MemFilesApi();
  await writeText(files, "/projects/demo/hello.txt", "Hello from the granted folder.\n");
  await writeText(files, "/private/diary.txt", "Nobody granted this folder.\n");
  return files;
}

async function boot(base: URL) {
  const slots = new Slots();
  const profile = createSystemProfile({
    storage: localStorage,
    prefix: `${APPLICATION}:`,
    vault: { keys: createIndexedDbKeyStore(`${APPLICATION}:vault`) },
  });
  await profile.vault.load();
  // The user's calls are not gated; a sandbox's are, by its grant and this policy.
  const security = createSystemSecurity({ slots });
  security.setPolicy({ actions: { read: "allow", write: "allow", admin: "block" } });
  const commands = createSystemCommands({ gate: security.gate });
  const kernel = createKernel({
    platform: { version: PLATFORM_VERSION, bindings: [] },
    slots,
    core: [systemProfileArchive, systemCommandsArchive, systemSecurityArchive],
    profile: profile.store,
    onError: (id, aspect, error) => console.error(`[kernel] ${id} (${aspect}):`, error),
    resolvers: {
      module: async (ref, { contributor }) => {
        const dir = contributor.manifest.aspects.client?.dir ?? "client";
        const folder = new URL(`archives/${contributor.id}/${dir}/`, base).href;
        const url = new URL(ref.module, folder).href;
        if (!url.startsWith(folder))
          throw new Error(`${contributor.id}: "${ref.module}" is not in its client folder`);
        const module = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
        return module[ref.export ?? "default"];
      },
    },
    activators: {
      client: (fragment, context) => {
        if (fragment.id === SYSTEM_PROFILE_ID) return profile.activate(context);
        if (fragment.id === SYSTEM_COMMANDS_ID) return commands.activate(context);
        if (fragment.id === SYSTEM_SECURITY_ID) return security.activate(context);
        return undefined;
      },
    },
  });
  await kernel.start();
  const archives = await Promise.all(FRAGMENTS.map((id) => fetchArchive(base, id)));
  for (const fragment of await kernel.install(archives)) await kernel.enable(fragment.id);
  await kernel.activate("client");
  return { kernel, slots, security, commands, vault: profile.vault };
}

/** An element with attributes and children. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

function grantPanel(broker: SandboxBroker, commands: readonly string[]) {
  const folder = h("dd", { "data-testid": "grant-folder" });
  const granted = h("dd", { "data-testid": "grant-commands" });
  const network = h("dd", { "data-testid": "grant-network" });
  const error = h("p", { class: "error", role: "alert" });
  const show = (grant: SandboxGrant) => {
    folder.textContent = grant.folder ?? "none";
    granted.textContent = grant.commands.length ? grant.commands.join(", ") : "none";
    network.textContent = grant.network.length ? grant.network.join(", ") : "none";
  };
  const change = (patch: Partial<SandboxGrant>) => {
    error.textContent = "";
    try {
      broker.setGrant({ ...broker.grant(), ...patch });
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };
  show(broker.grant());
  broker.observe(show);

  const choices = commands.map((command) => {
    const box = h("input", { type: "checkbox", value: command, "data-testid": "command-choice" });
    box.addEventListener("change", () => {
      const current = new Set(broker.grant().commands);
      if (box.checked) current.add(command);
      else current.delete(command);
      change({ commands: commands.filter((c) => current.has(c)) });
    });
    return h("label", {}, box, ` ${command}`);
  });
  const folderSelect = h(
    "select",
    { id: "grant-folder-choice" },
    h("option", { value: "" }, "none"),
    ...FOLDERS.map((f) => h("option", { value: f }, f)),
  );
  folderSelect.addEventListener("change", () => {
    const { folder: _, ...rest } = broker.grant();
    change(
      folderSelect.value ? { ...rest, folder: folderSelect.value } : { ...rest, folder: undefined },
    );
  });
  const networkInput = h("input", {
    id: "grant-network-choice",
    placeholder: "https://api.example.org",
  });
  const grantNetwork = h("button", { type: "button" }, "Grant network");
  grantNetwork.addEventListener("click", () => {
    const origins = networkInput.value
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    change({ network: origins });
  });

  return h(
    "section",
    { "aria-labelledby": "grant-title", "data-testid": "grant" },
    h("h2", { id: "grant-title" }, "Grant"),
    h("p", { class: "hint" }, "What this sandbox may reach. Nothing until you grant it."),
    h(
      "dl",
      {},
      h("dt", {}, "Folder"),
      folder,
      h("dt", {}, "Commands"),
      granted,
      h("dt", {}, "Network"),
      network,
    ),
    h("fieldset", {}, h("legend", {}, "Commands"), ...choices),
    h("p", {}, h("label", { for: "grant-folder-choice" }, "Folder"), " ", folderSelect),
    h(
      "p",
      {},
      h("label", { for: "grant-network-choice" }, "Network"),
      " ",
      networkInput,
      " ",
      grantNetwork,
    ),
    error,
  );
}

async function main() {
  const base = new URL("./", location.href);
  const app = h("main");
  document.getElementById("app")?.replaceWith(app);
  const { slots, security, commands, vault } = await boot(base);

  const location_ = sandboxOrigin(
    new URL(location.href),
    document.querySelector<HTMLMetaElement>('meta[name="sandbox-origin"]')?.content || undefined,
  );
  const broker = createSandboxBroker({
    id: location_.id,
    security,
    bus: commands.bus,
    files: await workspace(),
  });
  const frameBox = h("div", { class: "frame" });
  const sandbox = openSandboxFrame({ origin: location_.origin, broker, container: frameBox });

  const appCommands = commands.bus
    .list()
    .filter((c) => !isSystemId(c.fragment))
    .map((c) => c.id);
  const notes = h("p", { "data-testid": "notes" });
  const showNotes = async () => {
    const { notes: list } = await commands.bus.call<{ notes: string[] }>(
      "org.statewalker.notebook/list-notes",
      {},
    );
    notes.textContent = list.join(" · ");
  };
  await showNotes();

  const editor = h("textarea", {
    "data-testid": "script",
    spellcheck: "false",
    "aria-label": "Script",
  });
  editor.value = EXAMPLE;
  const output = h("pre", { "data-testid": "output", "aria-live": "polite" });
  const runButton = h("button", { type: "button" }, "Run");
  runButton.addEventListener("click", async () => {
    runButton.disabled = true;
    try {
      output.textContent = JSON.stringify(await sandbox.run(editor.value), null, 2);
    } catch (e) {
      const error = e as { code?: string; message?: string };
      output.textContent = JSON.stringify(
        { error: error.code ?? "Error", message: error.message },
        null,
        2,
      );
    } finally {
      runButton.disabled = false;
      await showNotes();
    }
  });

  app.append(
    h("h1", {}, "Sandbox"),
    h(
      "section",
      { "aria-labelledby": "sandbox-title" },
      h("h2", { id: "sandbox-title" }, "Sandbox"),
      h("p", {}, "Origin: ", h("code", { "data-testid": "sandbox-origin" }, sandbox.origin)),
      frameBox,
    ),
    grantPanel(broker, appCommands),
    h(
      "section",
      { "aria-labelledby": "script-title" },
      h("h2", { id: "script-title" }, "Script"),
      editor,
      h("p", {}, runButton),
      output,
    ),
    h(
      "section",
      { "aria-labelledby": "notes-title" },
      h("h2", { id: "notes-title" }, "Notebook"),
      notes,
    ),
  );

  window.sandboxApp = {
    bus: commands.bus,
    vault,
    broker,
    sandbox,
    installed: () => [...slots.getSnapshot(installedFragmentsSlot).keys()].sort(),
  };
  await sandbox.ready;
  app.append(h("span", { "data-testid": "sandbox-ready", hidden: "" }));
}

main().catch((error) => {
  console.error("[sandbox]", error);
  document.body.append(h("pre", { class: "error" }, String(error?.stack ?? error)));
});
