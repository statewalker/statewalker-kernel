// The client API as a fragment's client half sees it: one module whose bindings the host installs.
import { afterEach, describe, expect, it } from "vitest";
import {
  agents,
  type ClientAgentSession,
  ClientApiError,
  type ClientCommands,
  type ClientL10n,
  type ClientSettings,
  commands,
  dialogs,
  type HostServices,
  host,
  installClient,
  l10n,
  notifications,
  points,
  ServerPathError,
  servers,
  settings,
  translator,
  type UrlState,
} from "../src/index.js";

function fakeBus(): ClientCommands & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  const listed = [{ id: "org.example.notes/add-note" }];
  return {
    calls,
    async call<T>(id: string, input?: unknown) {
      calls.push([id, input]);
      return { ok: id } as T;
    },
    list: () => listed,
    observe(listener) {
      listener(listed);
      return () => {};
    },
  };
}

let uninstall: (() => void) | undefined;
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
});

describe("the client API", () => {
  it("refuses every call until the host installs it", async () => {
    await expect(commands.call("org.example.notes/add-note")).rejects.toBeInstanceOf(
      ClientApiError,
    );
    expect(() => commands.list()).toThrow(ClientApiError);
    expect(() => commands.observe(() => {})).toThrow(ClientApiError);
  });

  it("reaches the host's command bus once installed", async () => {
    const bus = fakeBus();
    uninstall = installClient({ commands: bus });
    await expect(commands.call("org.example.notes/add-note", { text: "a" })).resolves.toEqual({
      ok: "org.example.notes/add-note",
    });
    expect(bus.calls).toEqual([["org.example.notes/add-note", { text: "a" }]]);
    expect(commands.list().map((c) => c.id)).toEqual(["org.example.notes/add-note"]);
    const seen: string[][] = [];
    commands.observe((all) => seen.push(all.map((c) => c.id)));
    expect(seen).toEqual([["org.example.notes/add-note"]]);
  });

  it("takes one host at a time", () => {
    uninstall = installClient({ commands: fakeBus() });
    expect(() => installClient({ commands: fakeBus() })).toThrow(ClientApiError);
    uninstall();
    uninstall = installClient({ commands: fakeBus() });
    expect(commands.list()).toHaveLength(1);
  });
});

/** Host services recording what fragments ask of them. */
function fakeHost(): HostServices & { log: unknown[][] } {
  const log: unknown[][] = [];
  let url: UrlState = { path: "", query: {} };
  const listeners = new Set<(state: UrlState) => void>();
  return {
    log,
    clipboard: {
      async writeText(text) {
        log.push(["writeText", text]);
      },
      readText: async () => "pasted",
    },
    files: {
      async pickFile(options) {
        log.push(["pickFile", options]);
        return { blobs: [], names: [] };
      },
    },
    urlState: {
      read: async () => url,
      async write(state) {
        url = state;
        for (const listener of listeners) listener(state);
      },
      observe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}

describe("host services through the client API", () => {
  it("refuses every call until the host installs them", async () => {
    await expect(host.clipboard.writeText("a")).rejects.toBeInstanceOf(ClientApiError);
    uninstall = installClient({ commands: fakeBus() });
    await expect(host.urlState.read()).rejects.toBeInstanceOf(ClientApiError);
    expect(() => host.urlState.observe(() => {})).toThrow(ClientApiError);
  });

  it("reaches the host's clipboard, file pickers and URL state once installed", async () => {
    const services = fakeHost();
    uninstall = installClient({ commands: fakeBus(), host: services });
    await host.clipboard.writeText("Buy milk");
    await expect(host.clipboard.readText()).resolves.toBe("pasted");
    await expect(host.files.pickFile({ accept: [".md"] })).resolves.toEqual({
      blobs: [],
      names: [],
    });
    const seen: UrlState[] = [];
    const stop = host.urlState.observe((state) => seen.push(state));
    await host.urlState.write({ path: "/notes", query: { views: "a" } });
    stop();
    await host.urlState.write({ path: "/", query: {} });
    await expect(host.urlState.read()).resolves.toEqual({ path: "/", query: {} });
    expect(seen).toEqual([{ path: "/notes", query: { views: "a" } }]);
    expect(services.log).toEqual([
      ["writeText", "Buy milk"],
      ["pickFile", { accept: [".md"] }],
    ]);
  });
});

describe("dialogs and notifications", () => {
  it("are refused before the install, and when the host installed no workbench", async () => {
    await expect(dialogs.show("org.example.notes/new-note")).rejects.toMatchObject({
      kind: "not-installed",
    });
    uninstall = installClient({ commands: fakeBus() });
    await expect(dialogs.show("org.example.notes/new-note")).rejects.toMatchObject({
      kind: "not-installed",
    });
    await expect(notifications.show("org.example.notes/saved")).rejects.toBeInstanceOf(
      ClientApiError,
    );
  });

  it("reach the host's workbench and return the user's answer", async () => {
    const raised: unknown[][] = [];
    uninstall = installClient({
      commands: fakeBus(),
      dialogs: {
        async show(id, params) {
          raised.push(["dialog", id, params]);
          return { action: "add", value: "Milk" };
        },
      },
      notifications: {
        async show(id, params) {
          raised.push(["notification", id, params]);
          return { action: "undo" };
        },
      },
    });
    await expect(dialogs.show("org.example.notes/new-note", { who: "you" })).resolves.toEqual({
      action: "add",
      value: "Milk",
    });
    await expect(notifications.show("org.example.notes/saved")).resolves.toEqual({
      action: "undo",
    });
    expect(raised).toEqual([
      ["dialog", "org.example.notes/new-note", { who: "you" }],
      ["notification", "org.example.notes/saved", undefined],
    ]);
  });
});

describe("settings", () => {
  /** The host's settings: one value per fragment namespace. */
  function fakeSettings(): ClientSettings {
    const values: Record<string, Record<string, string | number | boolean>> = {
      "org.example.notes": { sort: "added" },
      "org.example.other": { sort: "theirs" },
    };
    return {
      of: (fragment) => ({
        values: () => ({ ...values[fragment] }),
        get: (key) => values[fragment]?.[key],
        set(key, value) {
          values[fragment] = { ...values[fragment], [key]: value as string };
        },
        reset(key) {
          if (key) delete values[fragment]?.[key];
          else values[fragment] = {};
        },
        observe(listener) {
          listener({ ...values[fragment] });
          return () => {};
        },
      }),
    };
  }

  it("are refused before the install, and when the host installed none", () => {
    expect(() => settings.of("org.example.notes").values()).toThrow(ClientApiError);
    uninstall = installClient({ commands: fakeBus() });
    expect(() => settings.of("org.example.notes").get("sort")).toThrow(ClientApiError);
    expect(() => settings.of("org.example.notes").observe(() => {})).toThrow(ClientApiError);
  });

  it("reach the host's settings, in the fragment's namespace", () => {
    uninstall = installClient({ commands: fakeBus(), settings: fakeSettings() });
    const mine = settings.of("org.example.notes");
    expect(mine.get("sort")).toBe("added");
    mine.set("sort", "alphabetical");
    expect(mine.values()).toEqual({ sort: "alphabetical" });
    expect(settings.of("org.example.other").get("sort")).toBe("theirs");
    const seen: unknown[] = [];
    mine.observe((values) => seen.push(values.sort));
    mine.reset("sort");
    expect(mine.get("sort")).toBeUndefined();
    expect(seen).toEqual(["alphabetical"]);
  });
});

/** An l10n model with a French bundle for one namespace, recording what is asked. */
function fakeL10n(): ClientL10n {
  let locale = "en";
  const listeners = new Set<(s: { locale: string; locales: readonly string[] }) => void>();
  const fr: Record<string, string> = { "org.example.notes\nview.add": "Ajouter {n}" };
  const fill = (text: string, params: Record<string, unknown> = {}) =>
    text.replace(/\{(\w+)\}/g, (w, k: string) => (params[k] === undefined ? w : String(params[k])));
  const state = () => ({ locale, locales: ["en", "fr"] });
  return {
    locale: () => locale,
    locales: () => ["en", "fr"],
    setLocale(next) {
      locale = next;
      for (const l of listeners) l(state());
    },
    text(namespace, key, options = {}) {
      const found = locale === "fr" ? fr[`${namespace}\n${key}`] : undefined;
      return fill(found ?? options.fallback ?? key, options.params);
    },
    format: (text, params) => fill(text, params),
    observe(listener) {
      listeners.add(listener);
      listener(state());
      return () => listeners.delete(listener);
    },
  };
}

describe("the client API's l10n", () => {
  it("refuses before the host installs it", () => {
    uninstall = installClient({ commands: fakeBus() });
    expect(() => l10n.locale()).toThrow(ClientApiError);
    expect(() => translator("org.example.notes")("view.add")).toThrow(ClientApiError);
  });

  it("gives a fragment's texts in the interface language and follows its changes", () => {
    uninstall = installClient({ commands: fakeBus(), l10n: fakeL10n() });
    const t = translator("org.example.notes");
    expect(t("view.add", { n: 2 }, "Add {n}")).toBe("Add 2");
    const seen: string[] = [];
    const stop = l10n.observe((s) => seen.push(s.locale));
    l10n.setLocale("fr");
    expect(l10n.locale()).toBe("fr");
    expect(t("view.add", { n: 2 }, "Add {n}")).toBe("Ajouter 2");
    expect(t("view.other")).toBe("view.other");
    expect(l10n.locales()).toEqual(["en", "fr"]);
    expect(l10n.format("{a}", { a: 1 })).toBe("1");
    stop();
    expect(seen).toEqual(["en", "fr"]);
  });
});

// statewalker/statewalker-root#436: a fragment's client half reaches its own server half.
describe("servers", () => {
  function fakeServers(available = true) {
    const requests: Request[] = [];
    return {
      requests,
      api: {
        base: "http://app.test/notes/",
        available: (id: string) => available && id === "org.example.notes",
        ready: () => Promise.resolve(),
        async fetch(request: Request) {
          requests.push(request);
          return new Response("ok");
        },
      },
    };
  }

  it("refuses before the install", async () => {
    await expect(servers.of("org.example.notes").fetch("notes")).rejects.toBeInstanceOf(
      ClientApiError,
    );
  });

  it("gives a fragment its own server half's base and a fetch bound to it", async () => {
    const fake = fakeServers();
    uninstall = installClient({ commands: fakeBus(), servers: fake.api });
    const own = servers.of("org.example.notes");
    expect(own.base).toBe("http://app.test/notes/fragments/org.example.notes/");
    expect(own.available()).toBe(true);
    expect(servers.of("org.example.other").available()).toBe(false);
    const res = await own.fetch("notes/1?x=2", { method: "DELETE" });
    expect(await res.text()).toBe("ok");
    expect(fake.requests.map((r) => [r.method, r.url])).toEqual([
      ["DELETE", "http://app.test/notes/fragments/org.example.notes/notes/1?x=2"],
    ]);
  });

  it("refuses paths that leave the fragment's own base", async () => {
    const fake = fakeServers();
    uninstall = installClient({ commands: fakeBus(), servers: fake.api });
    const own = servers.of("org.example.notes");
    for (const path of [
      "../org.example.other/notes",
      "notes/../../org.example.other/x",
      "/fragments/org.example.other/x",
      "//evil.example/x",
      "http://evil.example/x",
      "%2e%2e/org.example.other/x",
    ])
      await expect(own.fetch(path), path).rejects.toBeInstanceOf(ServerPathError);
    expect(fake.requests).toEqual([]);
  });

  it("sends a path the URL parser takes, even with a bare %, and refuses none of those", async () => {
    const fake = fakeServers();
    uninstall = installClient({ commands: fakeBus(), servers: fake.api });
    const own = servers.of("org.example.notes");
    await own.fetch("notes/50%");
    await own.fetch("notes/caf%C3%A9");
    expect(fake.requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/notes/fragments/org.example.notes/notes/50%",
      "/notes/fragments/org.example.notes/notes/caf%C3%A9",
    ]);
    // A bare % beside an escaped climb is still refused.
    await expect(own.fetch("%2e%2e/50%/x")).rejects.toBeInstanceOf(ServerPathError);
  });

  it("refuses an id that is not a fragment id", () => {
    uninstall = installClient({ commands: fakeBus(), servers: fakeServers().api });
    expect(() => servers.of("../x")).toThrow(ServerPathError);
  });

  // statewalker/statewalker-root#532: a WebSocket to the fragment's own server half (Lunora's live
  // queries), through the host's connect seam.
  describe("WebSocket", () => {
    function withConnect() {
      const fake = fakeServers();
      const opened: [string, string | string[] | undefined][] = [];
      const socket = { readyState: 0 } as unknown as WebSocket;
      const api = {
        ...fake.api,
        connect(url: string, protocols?: string | string[]) {
          opened.push([url, protocols]);
          return socket;
        },
      };
      return { api, opened, socket };
    }

    it("opens a socket inside the fragment's base through the host, ws or http", () => {
      const { api, opened, socket } = withConnect();
      uninstall = installClient({ commands: fakeBus(), servers: api });
      const WS = servers.of("org.example.notes").WebSocket;
      expect(new WS("ws://app.test/notes/fragments/org.example.notes/_lunora/ws?x=1", "p")).toBe(
        socket,
      );
      new WS("http://app.test/notes/fragments/org.example.notes/live");
      expect(opened).toEqual([
        ["ws://app.test/notes/fragments/org.example.notes/_lunora/ws?x=1", "p"],
        ["ws://app.test/notes/fragments/org.example.notes/live", undefined],
      ]);
      expect(WS.OPEN).toBe(1);
      expect(WS.CLOSED).toBe(3);
    });

    it("refuses a socket outside the fragment's base, sending nothing", () => {
      const { api, opened } = withConnect();
      uninstall = installClient({ commands: fakeBus(), servers: api });
      const WS = servers.of("org.example.notes").WebSocket;
      for (const url of [
        "ws://app.test/notes/fragments/org.example.other/ws",
        "ws://evil.example/notes/fragments/org.example.notes/ws",
        "ws://app.test/notes/fragments/org.example.notes/../org.example.other/ws",
        "wss://app.test/notes/fragments/org.example.notes/ws",
      ])
        expect(() => new WS(url), url).toThrow(ServerPathError);
      expect(opened).toEqual([]);
    });

    it("refuses on a host without sockets, and before the install", () => {
      const WS = servers.of("org.example.notes").WebSocket;
      expect(() => new WS("ws://app.test/notes/fragments/org.example.notes/ws")).toThrow(
        ClientApiError,
      );
      uninstall = installClient({ commands: fakeBus(), servers: fakeServers().api });
      expect(() => new WS("ws://app.test/notes/fragments/org.example.notes/ws")).toThrow(
        ClientApiError,
      );
    });
  });
});

describe("points", () => {
  it("refuses before the install, and on a host without them", () => {
    expect(() => points.observe("org.example.notes", "actions", () => {})).toThrow(ClientApiError);
    uninstall = installClient({ commands: fakeBus() });
    expect(() => points.observe("org.example.notes", "actions", () => {})).toThrow(ClientApiError);
  });

  it("passes the owner's point and listener to the host", () => {
    const asked: string[] = [];
    uninstall = installClient({
      commands: fakeBus(),
      points: {
        observe(owner, name, listener) {
          asked.push(`${owner}/${name}`);
          listener([
            {
              id: "x#0",
              contributor: "org.example.x",
              data: { title: "X" },
              call: async <T>() => 1 as T,
            },
          ]);
          return () => asked.push("stopped");
        },
      },
    });
    const seen: unknown[] = [];
    const stop = points.observe("org.example.notes", "actions", (all) =>
      seen.push(all.map((e) => e.data)),
    );
    stop();
    expect(asked).toEqual(["org.example.notes/actions", "stopped"]);
    expect(seen).toEqual([[{ title: "X" }]]);
  });
});

describe("agents", () => {
  it("refuses before the install, and on a host without system.agents", () => {
    expect(() => agents.sessions()).toThrow(ClientApiError);
    uninstall = installClient({ commands: fakeBus() });
    expect(() => agents.start()).toThrow(ClientApiError);
    expect(() => agents.modes).toThrow(ClientApiError);
    // Whether agents can run is answered without one: a chat view hides itself, nothing throws.
    expect(agents.available()).toBe(false);
  });

  it("reaches system.agents' sessions: start, list and follow them", () => {
    const session = { id: "s1" } as ClientAgentSession;
    const started: string[] = [];
    uninstall = installClient({
      commands: fakeBus(),
      agents: {
        modes: ["default", "read-only"],
        available: () => false,
        plugins: () => [{ id: "org.example.planner/planner", name: "planner" }],
        start() {
          started.push("start");
          return session;
        },
        sessions: () => [session],
        observe(listener) {
          listener([session]);
          return () => started.push("stopped");
        },
      },
    });
    expect(agents.modes).toEqual(["default", "read-only"]);
    expect(agents.available()).toBe(false);
    expect(agents.plugins().map((p) => p.id)).toEqual(["org.example.planner/planner"]);
    expect(agents.start()).toBe(session);
    expect(agents.sessions()).toEqual([session]);
    const seen: string[][] = [];
    agents.observe((all) => seen.push(all.map((s) => s.id)))();
    expect(seen).toEqual([["s1"]]);
    expect(started).toEqual(["start", "stopped"]);
  });
});
