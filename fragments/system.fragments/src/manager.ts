// The fragment manager (statewalker-root#261): the model behind system.fragments' consent screen and
// manager view. React-free; the kernel does the work, the manager says what it will do and why not.
//
//   inspect(files, { source })  what the user consents to: the archive's identity and content hash,
//                               its platform range, bindings, requirements (installed, proposed
//                               from the catalog, or missing), agent plugins, secrets and command
//                               exposures, and every reason the kernel would refuse it
//   install(summary)            the archive and the proposed requirements, all or nothing, enabled
//   list()                      the app's fragments: state, failures with their error, dependents
//   enable / disable / retry / remove(id, { withData })
import {
  activeFragmentsSlot,
  archiveHash,
  type ClassMigration,
  DISABLEABLE_CORE,
  type ExtensionDeclaration,
  enabledFragmentsSlot,
  type FragmentFiles,
  FragmentInstallError,
  type FragmentManifest,
  failedFragmentsSlot,
  type InstalledFragment,
  installedFragmentsSlot,
  type Kernel,
  type PlatformInfo,
  type Refusal,
  readAspectFiles,
  readManifest,
  readMigrations,
  resolvedFragmentsSlot,
} from "@statewalker/kernel.core";
import semver from "semver";

/** Where the app's installable archives come from (in apps/notes, its built `archives/`). */
export interface FragmentCatalog {
  /**
   * The archive of `id`, or undefined when the catalog has none. With `version`, that version
   * of it (one `versions(id)` lists), for an upgrade.
   */
  load(id: string, version?: string): Promise<{ files: FragmentFiles; source: string } | undefined>;
  /** The versions of `id` the catalog offers, for the manager's upgrades. */
  versions?(id: string): Promise<readonly string[]>;
  /** The ids the catalog offers, for the manager view's list of installable fragments. */
  list?(): Promise<readonly string[]>;
}

/** A requirement of the archive: met by an installed fragment, proposed from the catalog, or missing. */
export interface RequirementSummary {
  readonly id: string;
  readonly range: string;
  readonly state: "installed" | "proposed" | "missing";
  /** The installed or proposed version. */
  readonly version?: string;
  /** Where a proposed one comes from. */
  readonly source?: string;
  /** Whether an installed one is enabled (a disabled one leaves the new fragment unresolved). */
  readonly enabled?: boolean;
}

/** A command the archive contributes, with the exposures it opts in to. */
export interface ExposureSummary {
  /** `<fragment-id>/<operation-id>`. */
  readonly command: string;
  /** `agent`, `http`, `mcp`, `task`: who besides the bus may call it. */
  readonly exposures: readonly string[];
}

/** What the user consents to before an install. */
export interface ConsentSummary {
  /** The fragment, as far as its manifest reads. */
  readonly id?: string;
  readonly version?: string;
  readonly name?: string;
  readonly description?: string;
  /** Where the archive came from (a URL, a file name, the app's catalog). */
  readonly source: string;
  /** Its content hash (`archiveHash`). */
  readonly archive: string;
  readonly platform?: { readonly range: string; readonly fits: boolean };
  readonly bindings: readonly { readonly name: string; readonly offered: boolean }[];
  readonly requires: readonly RequirementSummary[];
  /** Whether it has a server half (a `wrangler.jsonc` project). */
  readonly server: boolean;
  /** What its agent aspect contributes to `agent-plugins`. */
  readonly agentPlugins: readonly Record<string, unknown>[];
  /** The secrets it declares (on a `secrets` point). */
  readonly secrets: readonly Record<string, unknown>[];
  /** Its commands exposed beyond the bus. */
  readonly exposures: readonly ExposureSummary[];
  /**
   * Every reason the kernel would refuse the install now (its own checks): this archive's, and
   * its proposed requirements'.
   */
  readonly refusals: readonly Refusal[];
  readonly installable: boolean;
  /** The archive itself, a frozen copy of the files inspected. */
  readonly files: FragmentFiles;
  /**
   * The requirements proposed from the catalog, installed with it, each after its own
   * requirements: everything the consent screen shows for them too, their refusals among
   * `refusals`. Their own `proposed` is empty.
   */
  readonly proposed: readonly ConsentSummary[];
}

/** An installed fragment, as the manager view lists it. */
export interface FragmentEntry {
  readonly id: string;
  readonly version: string;
  readonly name?: string;
  readonly enabled: boolean;
  /**
   * `active`: its aspects run; `failed`: an aspect's activation threw; `unresolved`: enabled, a
   * requirement missing or disabled; `disabled`; `installed`: enabled and resolved, nothing to run.
   */
  readonly state: "active" | "failed" | "unresolved" | "disabled" | "installed";
  readonly failures: readonly { readonly aspect: string; readonly message: string }[];
  /** The enabled fragments that require it (taken along by a cascading disable). */
  readonly dependents: readonly string[];
}

/** One migration an upgrade runs: its tag and the Durable Object classes it changes. */
export interface MigrationSummary {
  readonly tag: string;
  readonly created: readonly string[];
  readonly renamed: readonly { readonly from: string; readonly to: string }[];
  /** Classes whose objects and data the migration deletes. */
  readonly deleted: readonly string[];
}

/** What the user agrees to before an upgrade: the new archive's items, and what the upgrade does. */
export interface UpgradeSummary extends ConsentSummary {
  /** The installed version it replaces. */
  readonly from: string;
  /** The migrations the new archive brings that the installed one lacks, in order. */
  readonly migrations: readonly MigrationSummary[];
  /** The classes those migrations delete, with their data: the upgrade needs a confirmation. */
  readonly deletes: readonly string[];
  /** Whether the upgrade can be rolled back afterwards: only when it runs no migration. */
  readonly rollback: boolean;
}

/** What an upgrade brings, as the host's `upgradeRefusal` sees it. */
export interface UpgradeTarget {
  readonly version: string;
  /** The class migrations of the new version the installed one lacks, in order. */
  readonly migrations: readonly ClassMigration[];
}

/** A later version of an installed fragment the catalog offers. */
export interface UpgradeOffer {
  readonly id: string;
  readonly version: string;
  readonly source: string;
  readonly files: FragmentFiles;
}

/**
 * The rollback of an upgraded fragment: the version it goes back to, or, once the upgrade ran a
 * migration, why it is refused.
 */
export interface RollbackSummary {
  readonly version: string;
  readonly refused?: string;
}

/** How an agent's install proposal ended. */
export type ProposalOutcome = "installed" | "declined" | "unavailable";

/**
 * An install an agent proposed (`system.fragments/propose-install`), once the user allowed the
 * call: the consent summary of the catalog's archive, waiting for the user's accept or decline.
 */
export interface InstallProposal {
  readonly id: number;
  /** The fragment proposed. */
  readonly fragment: string;
  /** Why the agent proposes it, in its words. */
  readonly reason?: string;
  readonly summary: ConsentSummary;
}

export interface FragmentManager {
  inspect(files: FragmentFiles, options: { source: string }): Promise<ConsentSummary>;
  /**
   * Install the archive and its proposed requirements, all or nothing, then enable them
   * (requirements first). Rejects with the kernel's `FragmentInstallError`, nothing installed.
   */
  install(summary: ConsentSummary): Promise<InstalledFragment[]>;
  /** The app's fragments (no core fragment), in install order. */
  list(): FragmentEntry[];
  enable(id: string): Promise<void>;
  /** Refused while enabled fragments require it, unless `cascade` (which disables them too). */
  disable(id: string, options?: { cascade?: boolean }): Promise<void>;
  /** Activate again the aspects that failed. */
  retry(id: string): Promise<void>;
  /** Keep the fragment's data, unless `withData`. */
  remove(id: string, options?: { withData?: boolean; cascade?: boolean }): Promise<void>;
  /** The catalog's fragments that are not installed: what the view offers to install. */
  available(): Promise<{ id: string; source: string; files: FragmentFiles }[]>;
  /**
   * The platform's core fragments the user may enable and disable (only `system.agents`), with
   * their state. `enable` and `disable` take them; `remove` and `retry` refuse them.
   */
  optional(): FragmentEntry[];
  /**
   * Propose installing the catalog's fragment `id`: its consent summary joins `proposals()`, and
   * the promise settles once the user accepts (`installed`) or declines (`declined`). `unavailable`
   * at once when the catalog lacks it, `installed` when it is installed already. Installs nothing
   * by itself: only `acceptProposal`, the user's consent, does.
   */
  propose(id: string, options?: { reason?: string }): Promise<ProposalOutcome>;
  /** The proposals waiting for the user's consent, oldest first. */
  proposals(): readonly InstallProposal[];
  /** The user consents: install the proposal's summary (as `install`); it settles `installed`. */
  acceptProposal(id: number): Promise<InstalledFragment[]>;
  /** The user declines: nothing is installed; it settles `declined`. */
  declineProposal(id: number): void;
  /** The catalog's versions of installed fragment `id` later than its own, oldest first. */
  upgrades(id: string): Promise<UpgradeOffer[]>;
  /**
   * What upgrading installed fragment `id` to the archive `files` brings and does: its consent
   * items, the migrations it runs, the classes they delete, whether a rollback stays possible, and
   * every reason the kernel or the host would refuse it.
   */
  inspectUpgrade(
    id: string,
    files: FragmentFiles,
    options: { source: string },
  ): Promise<UpgradeSummary>;
  /**
   * Upgrade to the archive the user saw (`ConsentMismatchError` otherwise): deactivate, swap,
   * migrate, activate. An upgrade deleting classes is refused (`FragmentDeletesClassesError`)
   * unless `confirmDeletedClasses`; nothing changes then.
   */
  upgrade(summary: UpgradeSummary, options?: { confirmDeletedClasses?: boolean }): Promise<void>;
  /** The rollback fragment `id` is offered, refused with the reason after migrations; none without an upgrade. */
  rollbackOf(id: string): Promise<RollbackSummary | undefined>;
  /** Go back to the version the last upgrade replaced; refused (`FragmentRollbackError`) after migrations. */
  rollback(id: string): Promise<void>;
  /** Called whenever `list()`, `optional()` or `proposals()` may answer differently; returns the disposer. */
  observe(listener: () => void): () => void;
}

const ASPECTS = ["server", "client", "agent"] as const;

/** The extension declarations of every aspect file of an archive (unreadable ones skipped). */
function extensionsOf(
  files: FragmentFiles,
  manifest: FragmentManifest,
): { aspect: string; extension: ExtensionDeclaration }[] {
  const { aspects } = readAspectFiles(files, manifest);
  const out: { aspect: string; extension: ExtensionDeclaration }[] = [];
  for (const aspect of ASPECTS)
    for (const extension of aspects[aspect]?.extensions ?? []) out.push({ aspect, extension });
  return out;
}

/** The short name of a point (`system.profile/secrets` → `secrets`). */
const pointName = (point: string) => point.slice(point.lastIndexOf("/") + 1);

const record = (data: unknown): Record<string, unknown> =>
  data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : { value: data };

/**
 * `install` was given a summary that is not what `inspect` gives for its archives now: an archive
 * changed (or was forged) after the user consented, or the catalog offers other requirements.
 * Nothing is installed; inspect again and ask again.
 */
export class ConsentMismatchError extends Error {
  override name = "ConsentMismatchError";
}

/** The kernel's ranges: a prerelease satisfies a range it falls in. */
const RANGE = { includePrerelease: true };

export function createFragmentManager(options: {
  kernel: Kernel;
  /** The platform the kernel runs as (the same `platform` its options got): version and bindings. */
  platform: PlatformInfo;
  /** The app's installable archives, for requirements the host lacks. */
  catalog?: FragmentCatalog;
  /**
   * Why the host cannot upgrade or roll back `fragment` (a host that cannot run another version
   * of its server half), or undefined when it can. For an upgrade, `target` is the version
   * offered and the migrations it brings that the installed version lacks: a host that cannot
   * apply one of them (celld: no class renames or deletions) refuses it, saying why.
   */
  upgradeRefusal?: (fragment: InstalledFragment, target?: UpgradeTarget) => string | undefined;
}): FragmentManager {
  const { kernel, catalog, platform, upgradeRefusal } = options;
  const installed = () => kernel.slots.getSnapshot(installedFragmentsSlot);

  /** What one archive shows the user, from its own files: a frozen copy of them, and its manifest. */
  async function describe(input: FragmentFiles, source: string) {
    const files: FragmentFiles = Object.freeze({ ...input });
    const archive = await archiveHash(files);
    const read = readManifest(files);
    const base = {
      source,
      archive,
      bindings: [] as ConsentSummary["bindings"],
      server: false,
      agentPlugins: [] as ConsentSummary["agentPlugins"],
      secrets: [] as ConsentSummary["secrets"],
      exposures: [] as ConsentSummary["exposures"],
      files,
    };
    if (!read.manifest) return { draft: base, refusal: read.refusal };
    const manifest = read.manifest;
    const fits =
      manifest.engines.platform === "*" ||
      semver.satisfies(platform.version, manifest.engines.platform, RANGE);
    const offered = new Set(platform.bindings ?? []);
    const extensions = extensionsOf(files, manifest);
    const exposures: ExposureSummary[] = [];
    for (const { extension } of extensions) {
      if (pointName(extension.point) !== "commands") continue;
      const data = record(extension.data);
      const operationId = record(data.operation).operationId;
      const exposed = Object.keys(record(data.exposures ?? {}));
      if (typeof operationId === "string" && exposed.length)
        exposures.push({ command: `${manifest.id}/${operationId}`, exposures: exposed });
    }
    return {
      manifest,
      draft: {
        ...base,
        id: manifest.id,
        version: manifest.version,
        ...(manifest.name ? { name: manifest.name } : {}),
        ...(manifest.description ? { description: manifest.description } : {}),
        platform: { range: manifest.engines.platform, fits },
        bindings: (manifest.bindings ?? []).map((name) => ({ name, offered: offered.has(name) })),
        server: manifest.aspects.server !== undefined,
        agentPlugins: extensions
          .filter(({ extension }) => pointName(extension.point) === "agent-plugins")
          .map(({ extension }) => record(extension.data)),
        secrets: extensions
          .filter(({ extension }) => pointName(extension.point) === "secrets")
          .map(({ extension }) => record(extension.data)),
        exposures,
      },
    };
  }

  async function inspect(
    input: FragmentFiles,
    { source }: { source: string },
  ): Promise<ConsentSummary> {
    const root = await describe(input, source);
    if (!root.manifest)
      return {
        ...root.draft,
        requires: [],
        refusals: [root.refusal],
        installable: false,
        proposed: [],
      };

    // Requirements, in one walk: installed, else proposed from the catalog (with its own
    // requirements), else missing. Each fragment is visited once, so a cycle ends.
    type Described = Awaited<ReturnType<typeof describe>> & { manifest: FragmentManifest };
    const known = new Map<string, Described | null>([[root.manifest.id, root as Described]]);
    const requiresOf = new Map<string, RequirementSummary[]>();
    /** The proposed fragments, each after its requirements. */
    const proposed: Described[] = [];
    const enabled = kernel.slots.getSnapshot(enabledFragmentsSlot);
    const visit = async (owner: FragmentManifest) => {
      const list: RequirementSummary[] = [];
      requiresOf.set(owner.id, list);
      for (const [id, range] of Object.entries(owner.requires ?? {})) {
        const present = installed().get(id);
        if (present) {
          list.push(
            semver.satisfies(present.manifest.version, range, RANGE)
              ? {
                  id,
                  range,
                  state: "installed",
                  version: present.manifest.version,
                  enabled: enabled.has(id),
                }
              : { id, range, state: "missing", version: present.manifest.version },
          );
          continue;
        }
        if (!known.has(id)) {
          const loaded = await catalog?.load(id);
          const offered = loaded ? await describe(loaded.files, loaded.source) : undefined;
          if (offered?.manifest?.id === id) {
            known.set(id, offered as Described);
            await visit(offered.manifest);
            proposed.push(offered as Described);
          } else known.set(id, null);
        }
        const offered = known.get(id);
        if (offered && offered !== root && semver.satisfies(offered.manifest.version, range, RANGE))
          list.push({
            id,
            range,
            state: "proposed",
            version: offered.manifest.version,
            source: offered.draft.source,
          });
        else list.push({ id, range, state: "missing" });
      }
    };
    await visit(root.manifest);

    // The kernel's own checks over the batch the install would be: every reason it would refuse.
    const refusals = await kernel.check([...proposed.map((p) => p.draft.files), root.draft.files]);
    const summaryOf = (d: Described, own: readonly Refusal[]): ConsentSummary => ({
      ...d.draft,
      requires: requiresOf.get(d.manifest.id) ?? [],
      refusals: own,
      installable: own.length === 0,
      proposed: [],
    });
    return {
      ...summaryOf(root as Described, refusals),
      proposed: proposed.map((p) =>
        summaryOf(
          p,
          refusals.filter((r) => r.id === p.manifest.id),
        ),
      ),
    };
  }

  async function install(summary: ConsentSummary): Promise<InstalledFragment[]> {
    // What gets installed is what the user saw: the same archives, hashed again now.
    const fresh = await inspect(summary.files, { source: summary.source });
    const same =
      fresh.archive === summary.archive &&
      fresh.proposed.length === summary.proposed.length &&
      fresh.proposed.every((p, i) => p.archive === summary.proposed[i]?.archive);
    if (!same)
      throw new ConsentMismatchError(
        `the archives of "${summary.id ?? summary.source}" are not the ones the user consented to`,
      );
    if (!fresh.installable) throw new FragmentInstallError(fresh.refusals);
    // Requirements first, so each enable finds its requirements enabled.
    const done = await kernel.install([...fresh.proposed.map((p) => p.files), fresh.files]);
    for (const fragment of done) await kernel.enable(fragment.id);
    return done;
  }

  function list(core = false): FragmentEntry[] {
    const enabled = kernel.slots.getSnapshot(enabledFragmentsSlot);
    const resolved = kernel.slots.getSnapshot(resolvedFragmentsSlot);
    const entries: FragmentEntry[] = [];
    for (const fragment of installed().values()) {
      if (core ? !DISABLEABLE_CORE.includes(fragment.id) : fragment.core) continue;
      const failures: { aspect: string; message: string }[] = [];
      let active = false;
      for (const aspect of ASPECTS) {
        const failure = kernel.slots.getSnapshot(failedFragmentsSlot(aspect)).get(fragment.id);
        if (failure)
          failures.push({
            aspect,
            message: failure.error instanceof Error ? failure.error.message : String(failure.error),
          });
        if (kernel.slots.getSnapshot(activeFragmentsSlot(aspect)).has(fragment.id)) active = true;
      }
      const isEnabled = enabled.has(fragment.id);
      const state: FragmentEntry["state"] = !isEnabled
        ? "disabled"
        : failures.length
          ? "failed"
          : !resolved.has(fragment.id)
            ? "unresolved"
            : active
              ? "active"
              : "installed";
      entries.push({
        id: fragment.id,
        version: fragment.manifest.version,
        ...(fragment.manifest.name ? { name: fragment.manifest.name } : {}),
        enabled: isEnabled,
        state,
        failures,
        dependents: kernel.dependentsOf(fragment.id),
      });
    }
    return entries;
  }

  /**
   * Only the app's fragments: a core fragment is the platform's. `toggle` also lets through the
   * core fragments the user may enable and disable.
   */
  const own = (id: string, toggle = false) => {
    const fragment = installed().get(id);
    if (!fragment) throw new Error(`"${id}" is not installed`);
    if (fragment.core && !(toggle && DISABLEABLE_CORE.includes(id)))
      throw new Error(`"${id}" is a core fragment: the manager leaves it alone`);
    return fragment;
  };

  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const waiting = new Map<
    number,
    { proposal: InstallProposal; settle: (outcome: ProposalOutcome) => void }
  >();
  let nextProposal = 1;
  const settleProposal = (id: number, outcome: ProposalOutcome) => {
    const found = waiting.get(id);
    if (!found) throw new Error(`no install proposal ${id} waits`);
    waiting.delete(id);
    found.settle(outcome);
    changed();
  };

  const migrationsOf = (files: FragmentFiles) => {
    const read = readManifest(files);
    return read.manifest ? readMigrations(files, read.manifest).migrations : [];
  };

  async function inspectUpgrade(
    id: string,
    input: FragmentFiles,
    { source }: { source: string },
  ): Promise<UpgradeSummary> {
    const current = installed().get(id);
    const root = await describe(input, source);
    const known = new Set(current ? migrationsOf(current.files).map((m) => m.tag) : []);
    const added = migrationsOf(root.draft.files).filter((m) => !known.has(m.tag));
    const migrations: MigrationSummary[] = added.map((m) => ({
      tag: m.tag,
      created: [...(m.new_sqlite_classes ?? []), ...(m.new_classes ?? [])],
      renamed: (m.renamed_classes ?? []).map(({ from, to }) => ({ from, to })),
      deleted: [...(m.deleted_classes ?? [])],
    }));
    const refusals: Refusal[] = root.manifest
      ? await kernel.checkUpgrade(id, root.draft.files)
      : [root.refusal];
    const hostReason =
      current &&
      upgradeRefusal?.(current, {
        version: root.manifest?.version ?? "",
        migrations: added,
      });
    if (hostReason) refusals.push({ id, code: "host-refuses", message: hostReason });
    const enabled = kernel.slots.getSnapshot(enabledFragmentsSlot);
    const requires: RequirementSummary[] = Object.entries(root.manifest?.requires ?? {}).map(
      ([dep, range]) => {
        const present = installed().get(dep);
        return present && semver.satisfies(present.manifest.version, range, RANGE)
          ? {
              id: dep,
              range,
              state: "installed",
              version: present.manifest.version,
              enabled: enabled.has(dep),
            }
          : {
              id: dep,
              range,
              state: "missing",
              ...(present ? { version: present.manifest.version } : {}),
            };
      },
    );
    return {
      ...root.draft,
      requires,
      refusals,
      installable: refusals.length === 0,
      proposed: [],
      from: current?.manifest.version ?? "",
      migrations,
      deletes: migrations.flatMap((m) => m.deleted),
      rollback: migrations.length === 0,
    };
  }

  /** The host's own refusal of changing `id`'s version, thrown. */
  const hostAllows = (id: string) => {
    const fragment = own(id);
    const reason = upgradeRefusal?.(fragment);
    if (reason) throw new Error(reason);
    return fragment;
  };

  return {
    inspect,
    install,
    async upgrades(id) {
      const current = installed().get(id);
      if (!current || current.core || !catalog?.versions) return [];
      const later = (await catalog.versions(id))
        .filter((v) => semver.valid(v) && semver.gt(v, current.manifest.version))
        .sort(semver.compare);
      const offers: UpgradeOffer[] = [];
      for (const version of later) {
        const loaded = await catalog.load(id, version);
        if (loaded) offers.push({ id, version, ...loaded });
      }
      return offers;
    },
    inspectUpgrade,
    async upgrade(summary, { confirmDeletedClasses = false } = {}) {
      const id = summary.id ?? "";
      hostAllows(id);
      const fresh = await inspectUpgrade(id, summary.files, { source: summary.source });
      if (fresh.archive !== summary.archive)
        throw new ConsentMismatchError(
          `the archive of "${id}" is not the one the user consented to`,
        );
      if (!fresh.installable) throw new FragmentInstallError(fresh.refusals);
      await kernel.upgrade(id, fresh.files, { confirmDeletedClasses });
    },
    async rollbackOf(id) {
      const upgrade = await kernel.upgradeOf(id);
      if (!upgrade) return undefined;
      const version = upgrade.from.version;
      if (upgrade.migrations.length > 0)
        return {
          version,
          refused: `the migrations ${upgrade.migrations.join(", ")} have run on its data; its data would not fit ${version}`,
        };
      const reason = upgradeRefusal?.(own(id));
      return reason ? { version, refused: reason } : { version };
    },
    async rollback(id) {
      hostAllows(id);
      await kernel.rollback(id);
    },
    list: () => list(),
    optional: () => list(true),
    async propose(id, { reason } = {}) {
      if (installed().has(id)) return "installed";
      const loaded = await catalog?.load(id);
      if (!loaded) return "unavailable";
      const summary = await inspect(loaded.files, { source: loaded.source });
      return new Promise<ProposalOutcome>((settle) => {
        const proposal: InstallProposal = Object.freeze({
          id: nextProposal++,
          fragment: id,
          ...(reason !== undefined ? { reason } : {}),
          summary,
        });
        waiting.set(proposal.id, { proposal, settle });
        changed();
      });
    },
    proposals: () => [...waiting.values()].map((w) => w.proposal),
    async acceptProposal(id) {
      const found = waiting.get(id);
      if (!found) throw new Error(`no install proposal ${id} waits`);
      const done = await install(found.proposal.summary);
      settleProposal(id, "installed");
      return done;
    },
    declineProposal: (id) => settleProposal(id, "declined"),
    async enable(id) {
      own(id, true);
      await kernel.enable(id);
    },
    async disable(id, options) {
      own(id, true);
      await kernel.disable(id, options);
    },
    async retry(id) {
      own(id);
      for (const aspect of ASPECTS)
        if (kernel.slots.getSnapshot(failedFragmentsSlot(aspect)).has(id))
          await kernel.retry(aspect, id);
    },
    async remove(id, options) {
      own(id);
      await kernel.remove(id, options);
    },
    async available() {
      const ids = (await catalog?.list?.()) ?? [];
      const out: { id: string; source: string; files: FragmentFiles }[] = [];
      for (const id of ids) {
        if (installed().has(id)) continue;
        const loaded = await catalog?.load(id);
        if (loaded) out.push({ id, ...loaded });
      }
      return out;
    },
    observe(listener) {
      listeners.add(listener);
      const stops = [
        () => listeners.delete(listener),
        kernel.slots.observe(installedFragmentsSlot, () => listener()),
        kernel.slots.observe(enabledFragmentsSlot, () => listener()),
        kernel.slots.observe(resolvedFragmentsSlot, () => listener()),
        ...ASPECTS.flatMap((a) => [
          kernel.slots.observe(failedFragmentsSlot(a), () => listener()),
          kernel.slots.observe(activeFragmentsSlot(a), () => listener()),
        ]),
      ];
      return () => {
        for (const stop of stops) stop();
      };
    },
  };
}
