// The client half of tally (statewalker/statewalker-root#270): the Tally view places the server
// half's own A2UI surface in system.a2ui (origin `server`), and sends each of the surface's events
// (its buttons' actions) to the server half, applying the update it answers. React, system.a2ui
// and the client API come from the shell's import map.
import { servers } from "@statewalker/client.core";
import { installedA2ui } from "@statewalker/system.a2ui";
import { A2uiSurfaceView } from "@statewalker/system.a2ui/client";
import { useEffect, useState } from "react";

const ID = "org.statewalker.tally";
const SURFACE = `${ID}/tally`;
const server = servers.of(ID);

async function call(path: string, init?: RequestInit): Promise<{ messages: unknown[] }> {
  if (!server.available()) throw new Error("tally needs its server half, which does not run here");
  const res = await server.fetch(path, init);
  const body = await res.text();
  if (!res.ok) throw new Error(`tally server half: ${res.status} ${body || res.statusText}`.trim());
  return JSON.parse(body) as { messages: unknown[] };
}

/** An event of the surface, to the server half; its answer updates the surface. */
async function send(action: { readonly name: string; readonly context: unknown }): Promise<void> {
  const { messages } = await call("events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: action.name, context: action.context }),
  });
  const { errors } = await installedA2ui().process(messages, { origin: "server" });
  if (errors.length > 0) console.warn("[tally] the server half's update was refused:", errors);
}

/** Place the server half's surface, once. */
let placing: Promise<void> | undefined;
function place(): Promise<void> {
  const a2ui = installedA2ui();
  if (a2ui.surface(SURFACE)) return Promise.resolve();
  placing ??= call("surface")
    .then(async ({ messages }) => {
      const { errors } = await a2ui.process(messages, {
        origin: "server",
        title: "Tally",
        onAction: (action) => {
          send(action).catch((error: unknown) => console.warn("[tally]", error));
        },
      });
      if (errors.length > 0) throw new Error(JSON.stringify(errors));
    })
    .finally(() => {
      placing = undefined;
    });
  return placing;
}

export function TallyView() {
  const [ready, setReady] = useState(() => installedA2ui().surface(SURFACE) !== undefined);
  const [error, setError] = useState<string>();
  useEffect(() => {
    place().then(
      () => setReady(true),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);
  return (
    <div data-testid="tally-view" className="flex flex-col gap-3 p-4">
      {error ? <div role="alert">{error}</div> : null}
      {ready ? <A2uiSurfaceView surfaceId={SURFACE} /> : null}
    </div>
  );
}
