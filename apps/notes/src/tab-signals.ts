// Signals between the open tabs of the app (statewalker/statewalker-platform#131): the tabs share
// the user's profile (localStorage), but each runs its own kernel and its own view of what the
// profile records. A tab that changes a record the others act on says so here, once the change has
// settled, and the others bring their own state to the record. The record stays the truth: a
// signal names what changed, never the new value, so a tab that missed one still finds the record
// on its next start.
//
// One channel, many topics: an upgrade or a rollback of a fragment (`fragment-archive`) is the
// first; a change other tabs must apply (a fragment's secrets, statewalker/statewalker-platform#105)
// can be another, without a new mechanism.

/** The message a tab sends on a topic: what changed (an id), never a stored value. */
export interface TabSignal {
  readonly topic: string;
  readonly detail: Readonly<Record<string, string>>;
}

export interface TabSignals {
  /** Tell the other open tabs (not this one) that `topic` changed for `detail`. */
  announce(topic: string, detail: Readonly<Record<string, string>>): void;
  /** Call `listener` with each signal on `topic` another tab announces. Returns the disposer. */
  listen(topic: string, listener: (detail: Readonly<Record<string, string>>) => void): () => void;
  /** Stop sending and hearing signals (for the tests: a tab that hears nothing). */
  close(): void;
}

/** The topic of an upgrade or a rollback of a fragment: `{ id }`, its record already written. */
export const FRAGMENT_ARCHIVE_TOPIC = "fragment-archive";

/**
 * The app's tab signals on a BroadcastChannel named `name` (the application's id): every page of
 * this origin that opens the same name hears them. Without BroadcastChannel, signals go nowhere and
 * each tab keeps its own view until it is reloaded, as before.
 */
export function createTabSignals(name: string): TabSignals {
  const listeners = new Map<string, Set<(detail: Readonly<Record<string, string>>) => void>>();
  let channel: BroadcastChannel | undefined =
    typeof BroadcastChannel === "function" ? new BroadcastChannel(name) : undefined;
  if (channel)
    channel.onmessage = (event: MessageEvent) => {
      const signal = event.data as Partial<TabSignal> | null;
      if (typeof signal?.topic !== "string" || typeof signal.detail !== "object") return;
      for (const listener of listeners.get(signal.topic) ?? []) {
        try {
          listener(signal.detail as Readonly<Record<string, string>>);
        } catch (error) {
          console.error(`[tabs] a listener of ${signal.topic} failed:`, error);
        }
      }
    };
  return {
    announce(topic, detail) {
      channel?.postMessage({ topic, detail: { ...detail } } satisfies TabSignal);
    },
    listen(topic, listener) {
      let set = listeners.get(topic);
      if (!set) {
        set = new Set();
        listeners.set(topic, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
    close() {
      channel?.close();
      channel = undefined;
      listeners.clear();
    },
  };
}
