// The assistant's entry: boot the platform and render the workbench, with the fragments' server
// halves (system.tasks) where the launch configuration runs them, as apps/notes does
// (../../notes/src/main.tsx, without placement or settings).
import "@statewalker/system.workbench/theme.css";
import "@statewalker/system.workbench/client.css";
import "@statewalker/system.a2ui/client.css";
import "@statewalker/system.appearance/client.css";
import "@statewalker/system.profile/client.css";
import "@statewalker/system.settings/client.css";
import "@statewalker/system.fragments/client.css";
import "./app.css";
import type { Kernel } from "@statewalker/kernel.core";
import { createSurfaceDock } from "@statewalker/system.a2ui/client";
import { applyAppearance, BrandMark } from "@statewalker/system.appearance/client";
import type { FragmentSecrets } from "@statewalker/system.profile";
import { WorkbenchView } from "@statewalker/system.workbench/client";
import { createRoot } from "react-dom/client";
import { dropFragmentsServiceWorker, readLaunchConfig } from "../../notes/src/fragment-servers.js";
import { boot, MODEL_PROXY_ID } from "./boot.js";
import { QuestionsView } from "./questions.js";

const base = new URL(".", document.baseURI);
const launch = await readLaunchConfig(base);
window.launch = launch;
// A `browser` launch's ServiceWorker left in this origin would answer `/fragments/…` in its place.
if (launch.fragments !== "browser" && (await dropFragmentsServiceWorker(base))) {
  location.reload();
  await new Promise<never>(() => {});
}
let kernelKnown!: (known: { kernel: Kernel; secrets: FragmentSecrets }) => void;
const kernel = new Promise<{ kernel: Kernel; secrets: FragmentSecrets }>((resolve) => {
  kernelKnown = resolve;
});
let attempt: Promise<void> | undefined;

/** Settles once requests can reach the server halves; in this origin it starts them. */
function ready(): Promise<void> {
  if (launch.fragments !== "browser") return Promise.resolve();
  attempt ??= kernel
    .then(async (known) => {
      const { startFragmentServers } = await import("../../notes/src/fragment-servers.js");
      window.fragmentServers = await startFragmentServers(
        known.kernel,
        base,
        launch,
        known.secrets,
      );
    })
    .catch((error: unknown) => {
      attempt = undefined;
      console.error("[fragments] the server halves did not start:", error);
      throw error;
    });
  return attempt;
}

const platform = await boot({
  base,
  locale: navigator.language,
  ...(launch.bindings ? { bindings: launch.bindings } : {}),
  ...(launch.fragments === "none"
    ? {}
    : {
        servers: {
          base: base.href,
          available: (id) =>
            platform?.kernel.slots.getSnapshot(platform.slots.installed).get(id)?.manifest.aspects
              .server !== undefined,
          ready,
          fetch: (request) => fetch(request),
        },
        ...(launch.fragments === "browser"
          ? {
              started: (k: Kernel, system: { readonly secrets: FragmentSecrets }) => {
                kernelKnown({ kernel: k, secrets: system.secrets });
                ready().catch(() => {});
              },
              serverHalf: (id: string) => ready().then(() => window.fragmentServers?.ensure(id)),
              // The model proxy, its server half in this origin given the vault's key: each step
              // first brings the server half up to date with the secrets (a key just entered).
              modelProxy: async (request: Request) => {
                await ready();
                await window.fragmentServers?.ensure(MODEL_PROXY_ID);
                return fetch(request);
              },
            }
          : {}),
      }),
});
window.platform = platform;
applyAppearance(platform.appearance);
platform.workbench.setSurfaceSource(createSurfaceDock(platform.a2ui));
const app = document.getElementById("app");
if (!app) throw new Error("no #app element");
createRoot(app).render(
  <div className="app-frame">
    <div className="app-top">
      <BrandMark appearance={platform.appearance} />
    </div>
    <div className="app-workbench">
      <WorkbenchView workbench={platform.workbench} />
    </div>
    <QuestionsView agents={platform.agents} />
  </div>,
);
