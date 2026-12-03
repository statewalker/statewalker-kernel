// Fragments' secrets (statewalker-root#265): each fragment declares the secrets it uses on the
// `secrets` point, the user enters them (in the settings view), and the host gives a fragment's
// server half its own as env bindings. The values live in the vault, under the fragment's id as
// the namespace; a fragment's scope sets and clears only the names it declares, and gives no way
// to read a value back: only the host (system code) reads them, through `bindings`.
import type { ActivationContext, Extension } from "@statewalker/kernel.core";
import type { Vault, VaultStatus } from "./vault.js";

/** The point's short id, in system.profile's client aspect (`system.profile/secrets`). */
export const SECRETS_POINT = "secrets";

/** The form of a secret's name: an env binding name (`API_KEY`), at most 64 characters. */
export const SECRET_NAME_PATTERN = "^[A-Z][A-Z0-9_]{0,63}$";

/** The point's schema: one extension per secret. */
export const secretSchema = {
  type: "object",
  required: ["name"],
  additionalProperties: false,
  properties: {
    name: {
      description: "The env binding the server half reads it from (`API_KEY`).",
      type: "string",
      pattern: SECRET_NAME_PATTERN,
    },
    title: {
      description: "Its label in the settings view; the name by default.",
      type: "string",
      minLength: 1,
      maxLength: 128,
    },
    description: {
      description: "A line under the label: what it is for, where to get it.",
      type: "string",
      minLength: 1,
      maxLength: 512,
    },
  },
} as const;

/** The data of an extension to `secrets`. */
export interface SecretData {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
}

/** A declared secret, as the settings view shows it. */
export interface DeclaredSecret {
  readonly name: string;
  /** Its `title`, else its name. */
  readonly title: string;
  readonly description?: string;
}

/** A fragment's declared secrets, in declaration order. */
export interface FragmentSecretsDeclaration {
  readonly fragment: string;
  readonly secrets: readonly DeclaredSecret[];
}

/** What the settings view shows: never a value. */
export interface SecretsState {
  readonly status: VaultStatus;
  readonly fragments: readonly {
    readonly fragment: string;
    /** `set`: whether a value is stored; absent while the vault is not unlocked. */
    readonly secrets: readonly (DeclaredSecret & { readonly set?: boolean })[];
  }[];
}

export type SecretsErrorCode = "unknown-fragment" | "unknown-secret";

/** A fragment used a name it does not declare, or declares no secrets (is not resolved). */
export class SecretsError extends Error {
  readonly code: SecretsErrorCode;
  readonly fragment: string;
  readonly secret?: string;
  constructor(code: SecretsErrorCode, fragment: string, secret?: string) {
    super(
      code === "unknown-fragment"
        ? `${fragment} declares no secrets`
        : `${fragment} declares no secret ${JSON.stringify(secret)}`,
    );
    this.name = "SecretsError";
    this.code = code;
    this.fragment = fragment;
    if (secret !== undefined) this.secret = secret;
  }
}

/** One fragment's secrets: set and cleared by declared name; never read back. */
export interface FragmentSecretScope {
  readonly fragment: string;
  /** Store a value (a string up to 64 KiB). Throws `SecretsError`, `VaultLockedError`. */
  put(name: string, value: string): Promise<void>;
  /** Forget the value. Throws `SecretsError`, `VaultLockedError`. */
  delete(name: string): Promise<void>;
}

/** The fragments' secrets: their declarations, and the values in the vault. */
export interface FragmentSecrets {
  /** The resolved fragments' declarations, by fragment id. */
  declared(): readonly FragmentSecretsDeclaration[];
  /** The last state computed (declarations and whether each is set); `settled()` for a fresh one. */
  state(): SecretsState;
  /** Called at once, then after every change (declarations, the vault, a value). Returns a disposer. */
  observe(listener: (state: SecretsState) => void): () => void;
  /** Settles once the state follows the changes made before this call. */
  settled(): Promise<void>;
  /** The scope of `fragment`'s secrets. */
  of(fragment: string): FragmentSecretScope;
  /**
   * The host's (system code's): `fragment`'s own declared secrets that have a value, by name, as
   * its server half's env bindings. Empty while the vault is not unlocked.
   */
  bindings(fragment: string): Promise<Record<string, string>>;
  /**
   * "Remove with data": the fragment's secrets leave the vault. Only an unlocked vault can: a
   * locked one keeps them (reported on the console).
   */
  removeData(fragment: string): Promise<void>;
  /** Follow the `secrets` point (system.profile's client activator). Returns the cleanup. */
  activate(context: ActivationContext): () => void;
}

function declarationsOf(extensions: readonly Extension[]): FragmentSecretsDeclaration[] {
  const byFragment = new Map<string, DeclaredSecret[]>();
  for (const extension of extensions) {
    const data = extension.data as SecretData;
    let list = byFragment.get(extension.contributor);
    if (!list) {
      list = [];
      byFragment.set(extension.contributor, list);
    }
    // A name declared twice: the first declaration wins.
    if (list.some((s) => s.name === data.name)) continue;
    list.push({
      name: data.name,
      title: data.title ?? data.name,
      ...(data.description === undefined ? {} : { description: data.description }),
    });
  }
  return [...byFragment]
    .map(([fragment, secrets]) => ({ fragment, secrets }))
    .sort((a, b) => a.fragment.localeCompare(b.fragment));
}

export function createFragmentSecrets(vault: Vault): FragmentSecrets {
  let declarations: FragmentSecretsDeclaration[] = [];
  const unset = (status: VaultStatus): SecretsState => ({
    status,
    fragments: declarations.map((d) => ({ fragment: d.fragment, secrets: d.secrets })),
  });
  let current: SecretsState = unset(vault.state().status);
  const listeners = new Set<(state: SecretsState) => void>();

  /** The declared names of a resolved fragment; throws for anything else. */
  function declaredName(fragment: string, name: string) {
    const declaration = declarations.find((d) => d.fragment === fragment);
    if (!declaration) throw new SecretsError("unknown-fragment", fragment);
    if (!declaration.secrets.some((s) => s.name === name))
      throw new SecretsError("unknown-secret", fragment, name);
  }

  async function compute(): Promise<SecretsState> {
    const { status } = vault.state();
    if (status !== "unlocked") return unset(status);
    try {
      const fragments = [];
      for (const d of declarations) {
        const stored = new Set(await vault.secrets(d.fragment).names());
        fragments.push({
          fragment: d.fragment,
          secrets: d.secrets.map((s) => ({ ...s, set: stored.has(s.name) })),
        });
      }
      return { status, fragments };
    } catch {
      // Locked (or unreadable) while reading: the state as the vault is now.
      return unset(vault.state().status);
    }
  }

  // Refreshes run one after another; each publishes what it read.
  let queue: Promise<void> = Promise.resolve();
  function refresh(): Promise<void> {
    queue = queue.then(async () => {
      current = await compute();
      for (const listener of [...listeners]) {
        try {
          listener(current);
        } catch (error) {
          console.error("[system.profile] a secrets listener threw:", error);
        }
      }
    });
    return queue;
  }
  vault.observe(() => void refresh());

  return {
    declared: () => declarations,
    state: () => current,
    observe(listener) {
      listeners.add(listener);
      listener(current);
      return () => {
        listeners.delete(listener);
      };
    },
    settled: () => refresh(),
    of(fragment) {
      return {
        fragment,
        async put(name, value) {
          declaredName(fragment, name);
          await vault.secrets(fragment).put(name, value);
          void refresh();
        },
        async delete(name) {
          declaredName(fragment, name);
          await vault.secrets(fragment).delete(name);
          void refresh();
        },
      };
    },
    async bindings(fragment) {
      const declaration = declarations.find((d) => d.fragment === fragment);
      if (!declaration || vault.state().status !== "unlocked") return {};
      const scope = vault.secrets(fragment);
      const bindings: Record<string, string> = {};
      try {
        for (const { name } of declaration.secrets) {
          const value = await scope.get(name);
          if (value !== undefined) bindings[name] = value;
        }
      } catch {
        return {}; // locked while reading
      }
      return bindings;
    },
    async removeData(fragment) {
      const { status } = vault.state();
      if (status === "absent") return;
      if (status !== "unlocked") {
        console.warn(`[system.profile] ${fragment}: the vault is ${status}: its secrets are kept`);
        return;
      }
      const scope = vault.secrets(fragment);
      for (const name of await scope.names()) await scope.delete(name);
      void refresh();
    },
    activate(context) {
      const stop = context.extensions.observe(SECRETS_POINT, (all) => {
        declarations = declarationsOf(all);
        void refresh();
      });
      return () => {
        stop();
        declarations = [];
        void refresh();
      };
    },
  };
}
