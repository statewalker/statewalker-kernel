# system.fragments

## What it is

The core fragment that manages the app's fragments while the app runs. Its model, the fragment manager, does four things:

- it reads an archive before the user consents and says what the archive asks for: the consent summary;
- it installs the archive with the requirements it proposes from the app's catalog, all or nothing;
- it lists the installed fragments with their states;
- it enables, disables, retries and removes them;
- it upgrades them to the later versions the catalog offers, and rolls an upgrade back while no migration has run (statewalker/statewalker-root#262).

The kernel does the work; the manager says what will happen and why the kernel would refuse. Its client half is the manager view: the installed fragments with their actions, the catalog's fragments, an archive from a file, and the consent dialog every install passes through. It is a private workspace package, `@statewalker/system.fragments`, in two halves: `src/` (React-free, tested in Node) and `client/` (React).

## Why it exists

The spec statewalker/statewalker-root#215, through the ticket statewalker/statewalker-root#261, asks for fragments to be installed live once the user has agreed. The user must see the archive's identity and content hash, its platform range, bindings, requirements, server half, agent plugins, secrets and the command exposures beyond the bus, and must see every reason it would be refused before anything is installed. The ticket also asks for fragments to be disabled, re-enabled, retried after a failure, and removed with or without their data.

## How to use

```ts
import { createFragmentManager, systemFragmentsArchive } from "@statewalker/system.fragments";

const manager = createFragmentManager({ kernel, platform, catalog });
const summary = await manager.inspect(files, { source: "notes-export.zip" });
if (summary.installable) await manager.install(summary); // after the user agreed to `summary`
manager.list(); // [{ id, version, state: "active", failures: [], dependents: [] }, ...]
```

| Export | Provides |
| --- | --- |
| `systemFragmentsArchive`, `SYSTEM_FRAGMENTS_ID` | The fragment's files, for `createKernel({ core })`. |
| `createFragmentManager({ kernel, platform, catalog?, upgradeRefusal? })` | The manager. `catalog.load(id)` gives an archive the app offers, which becomes a proposed requirement; `catalog.versions(id)` and `catalog.load(id, version)` give the versions it offers as upgrades. `upgradeRefusal(fragment)` is the host's reason it cannot upgrade or roll back a fragment (one that cannot run another version of its server half), listed as a `host-refuses` refusal. |
| `FragmentManager.inspect(files, { source })` → `ConsentSummary` | What the user agrees to. It gives the archive's identity, its `archive` hash, `platform { range, fits }`, `bindings` (offered or not), `requires`, `server`, `agentPlugins`, `secrets` and `exposures`. Each entry of `requires` is installed (with `enabled`), proposed from the catalog, or missing. `refusals` holds every reason the kernel would refuse the batch (`kernel.check`), and `installable` is true when there are none. `proposed` holds a full summary for each proposed requirement, listed after its own requirements. `files` is a frozen copy of the archive's files. |
| `FragmentManager.install(summary)` | Inspects again and installs what was shown, all or nothing, then enables it, requirements first. If an archive is not the one inspected (`archive` hashes differ, or the catalog now offers another), it throws `ConsentMismatchError`. If the kernel refuses, it throws the kernel's `FragmentInstallError`. Either way, nothing is installed. |
| `FragmentManager.list()` → `FragmentEntry[]` | The app's fragments (no core fragment), each with its `state`, its `failures` (aspect and error message) and its enabled `dependents`. `state` is one of `active`, `failed`, `unresolved`, `disabled` or `installed`. |
| `enable(id)`, `disable(id, { cascade? })`, `retry(id)`, `remove(id, { withData?, cascade? })` | The kernel's operations. A cascading disable leaves dependents enabled but unresolved. Core fragments are refused. |
| `available()`, `observe(listener)` | The catalog's fragments not installed (`catalog.list`), and a listener called on every lifecycle change and every proposal change. |
| `optional()` | The platform's core fragments the user may turn off and on (only `system.agents`), as entries; `enable` and `disable` take them, `remove` and `retry` refuse them. The kernel keeps a disabled one disabled across restarts. |
| `propose(id, { reason? })` → `"installed" \| "declined" \| "unavailable"`, `proposals()`, `acceptProposal(n)`, `declineProposal(n)` | An install an agent proposed (statewalker-root#271): the catalog archive's consent summary waits in `proposals()` (`InstallProposal`: `id`, `fragment`, `reason`, `summary`) until the user accepts it (installed as `install` does, all or nothing) or declines it. It installs nothing by itself. `unavailable` when the catalog lacks the fragment, `installed` when it is there already. |
| `fragmentsCommands(manager, { open? })`, `PROPOSE_INSTALL_COMMAND` | The handlers of its commands. `system.fragments/propose-install` (`{ id, reason? }` → `{ outcome }`) is an agent tool whose exposure always asks (`agent: { action: "admin", ask: "always" }`): system.security asks the user even under an Allow-all policy, and once allowed the handler opens the manager view (`open`) and waits for the proposal's consent screen. |
| `upgrades(id)` → `UpgradeOffer[]` | The catalog's versions of installed fragment `id` later than its own, oldest first, each with its archive. |
| `inspectUpgrade(id, files, { source })` → `UpgradeSummary` | What the user agrees to before an upgrade: the consent items of the new archive, `from` (the installed version), `migrations` (each tag the new archive brings, with the classes it creates, renames and deletes), `deletes` (the classes those delete, with their data), `rollback` (whether a rollback stays possible: only with no migration), and `refusals`: the kernel's (`kernel.checkUpgrade`) and the host's. |
| `upgrade(summary, { confirmDeletedClasses? })` | Upgrades to the archive the user saw (`ConsentMismatchError` otherwise; `FragmentInstallError` with the refusals): the kernel deactivates it and its dependents, swaps the archive, runs the migrations and activates again. One deleting classes is refused (`FragmentDeletesClassesError`) unless `confirmDeletedClasses`; nothing changes then. |
| `rollbackOf(id)` → `RollbackSummary \| undefined`, `rollback(id)` | The rollback the last upgrade offers: `{ version }` to go back to, or `{ version, refused }` once the upgrade ran a migration (or the host cannot), with the reason; undefined without an upgrade. `rollback` goes back, refused (`FragmentRollbackError`) after migrations. |
| `ConsentMismatchError` | `install` was given a summary whose archives are not the ones inspected. |
| `./client`: `FragmentsView({ manager })`, `fragmentsModule(manager, { open? })`, `readArchiveFile(text)` | The manager view (`data-testid="fragments-view"`). Each installed fragment shows its state and failures, with retry, enable or disable, remove, and remove with data. Dependents are listed before a cascade, and a removal is confirmed. It also lists the catalog's fragments and offers "Install from a file", where an archive is a JSON object of file names to texts. Each installed fragment the catalog offers later versions of has an "Upgrade to <version>…" button (`fragment-upgrade`, `data-version`), which opens the upgrade dialog (`upgrade-dialog`: the consent rows, and `consent-from`, `consent-migrations`, `consent-rollback`). An upgrade deleting classes asks again (`fragments-confirm`, naming the classes): Cancel keeps the installed version and its data. After an upgrade, "Roll back to <version>" (`fragment-rollback`) shows while no migration has run; once one has, the reason shows instead (`fragment-rollback-refused`). Every install opens the consent dialog (`consent-dialog`), whose rows include `consent-source`, `consent-content-hash` and `consent-requires`; an agent's proposal opens the same dialog with a `consent-proposed-by` row (the agent's reason), and closing it declines. The "Platform" card (`optional-fragments`) turns system.agents off and on. The module also holds `proposeInstall`. Refused installs show their reasons, and declining changes nothing. |
| `./client.css` | The view's styles, plain CSS over the shadcn tokens. |

## Examples

An archive that needs a binding the platform does not offer cannot be installed, and the summary says why:

```ts
const summary = await manager.inspect(files, { source: "upload" });
summary.installable; // false
summary.refusals; // [{ code: "missing-binding", ... }]
```

## Related

- `@statewalker/kernel.core`: `install`, `enable`, `disable`, `retry`, `remove`, `dependentsOf` and the refusal codes.
- `@statewalker/cellb`: from 0.15.0, the fragment hosts' `remove(id, { withData: true })` deletes a server half's data.
