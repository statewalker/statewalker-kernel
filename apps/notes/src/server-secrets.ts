// Fragment secrets on a server host (statewalker/statewalker-platform#103, #111): the vault stays in
// the page (system.profile), and the page sends each fragment's bindings to the server it came from
// (`POST _launch/fragments/<id>/secrets`, scripts/launch.mjs) when launch.json says it takes them
// (`secrets`). The server keeps them in memory and loads that server half again with them.
//
// When this tab sends:
//   - a fragment's bindings changed in this tab (a value set or cleared, the vault unlocked): its
//     new set, compared by a digest, never by keeping the values;
//   - the vault locked: an empty set, for each fragment this tab gave secrets;
//   - at boot only when the vault is unlocked: a tab that starts locked sends nothing, so it does
//     not wipe what another tab sent (tabs that disagree: statewalker/statewalker-platform#105).
// A fragment placed on another host is left out (its home is not this server).

/** What this needs of system.profile's `FragmentSecrets`. */
export interface SecretsSource {
  declared(): readonly { readonly fragment: string }[];
  observe(listener: (state: { readonly status: string }) => void): () => void;
  bindings(fragment: string): Promise<Record<string, string>>;
}

export interface ServerSecretsOptions {
  /** The app's base URL: the server's `_launch/` is under it. */
  readonly base: URL;
  /** Whether fragment `id`'s server half runs on this server (not placed elsewhere). */
  readonly local: (id: string) => boolean;
  readonly fetch?: typeof fetch;
}

async function digest(bindings: Record<string, string>): Promise<string> {
  const text = JSON.stringify(Object.entries(bindings).sort(([a], [b]) => a.localeCompare(b)));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ServerSecrets {
  /** Settles once what the last change asked for has been sent. */
  settled(): Promise<void>;
  close(): void;
}

/** Keeps the server's copy of each fragment's secrets in step with this tab's vault. */
export function sendServerSecrets(
  secrets: SecretsSource,
  { base, local, fetch: fetchFn = fetch }: ServerSecretsOptions,
): ServerSecrets {
  /** The digest of the set last sent for each fragment; an empty set is not kept. */
  const sent = new Map<string, string>();
  const empty = digest({});
  const post = async (id: string, bindings: Record<string, string>) => {
    const response = await fetchFn(
      new URL(`_launch/fragments/${encodeURIComponent(id)}/secrets`, base),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bindings }),
      },
    );
    if (!response.ok)
      throw new Error(`${id}: the server did not take its secrets (${response.status})`);
  };
  const pass = async (status: string) => {
    if (status !== "unlocked") {
      // Locked (or gone): what this tab gave is taken back.
      for (const id of [...sent.keys()]) {
        await post(id, {});
        sent.delete(id);
      }
      return;
    }
    for (const { fragment } of secrets.declared()) {
      if (!local(fragment)) continue;
      const bindings = await secrets.bindings(fragment);
      const next = await digest(bindings);
      const last = sent.get(fragment) ?? (await empty);
      if (next === last) continue;
      await post(fragment, bindings);
      if (Object.keys(bindings).length) sent.set(fragment, next);
      else sent.delete(fragment);
    }
  };
  let queue: Promise<void> = Promise.resolve();
  const stop = secrets.observe(({ status }) => {
    queue = queue
      .then(() => pass(status))
      .catch((error: unknown) => {
        console.error("[fragments] secrets were not sent to the server:", error);
      });
  });
  return {
    settled: () => queue,
    close: stop,
  };
}
