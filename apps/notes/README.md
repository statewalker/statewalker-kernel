# apps/notes

## What it is

The notes demo of the platform (spec statewalker/statewalker-root#215, user story 63), private. It started as the shell tracer (statewalker/statewalker-root#252) and now shows the workbench chrome (statewalker/statewalker-root#254), A2UI surfaces (statewalker/statewalker-root#267), host services (statewalker/statewalker-root#258), its application definition (statewalker/statewalker-root#257): a brand in light and dark, baseline fragments and a default layout, in `application.json`, the three device modes with layouts remembered per mode (statewalker/statewalker-root#253), the interface language switched live (statewalker/statewalker-root#256), settings (statewalker/statewalker-root#255), and the secrets vault (statewalker/statewalker-root#264). In the browser, the kernel loads the core fragments `system.profile` (the user's profile in `localStorage`, under `org.statewalker.apps.notes:`, and its vault, opened from the activity bar's "Vault": secrets encrypted in the profile, unlocked with a password or a passkey, its key optionally remembered in IndexedDB), `system.commands`, `system.security` (the gate of the bus: peers' and agents' capabilities and the user's policy), `system.agents` (agent sessions, which the user may turn off in the Fragments view's "Platform" card; notes works the same without them, and they stay off after a reload: statewalker/statewalker-root#271), `system.workbench`, `system.a2ui`, `system.appearance`, `system.host`, `system.l10n`, `system.settings` (every fragment's settings in one view, opened from the activity bar's "Settings", the values in the profile) and `system.fragments` (the fragment manager, opened from the activity bar's "Fragments": the app's fragments installed live with the user's consent, enabled, disabled, retried and removed with or without their data; statewalker/statewalker-root#261), then fetches, installs, enables and activates the app's client-only fragments (its baseline, on a fresh profile):

- `notes` contributes a view to the `views` point, two commands (`add-note`, `new-note`) to the `commands` point, and, all statically, a menu bar menu, a context menu and a tab menu entry for its view, a keybinding (`Ctrl+Alt+N`), two status bar items (one shown while its view is active), an activity bar entry, a dialog and a notification. `new-note` asks for the note's text in that dialog, adds it, and reports it in that notification, whose Undo takes it back. Each note has a Copy button, which copies it through system.host's clipboard service. Its settings page (system.settings' `settings` point) declares two settings the view follows through the client API: `sort` (`added` or `alphabetical`) and `copyButtons` (whether the Copy buttons show), labelled in English and French. Its texts come in English and French bundles on system.l10n's `l10n` point (the French one leaves the view's count out on purpose, so French shows the English text); its view reads them through the client API's `translator`.
- `surfaces` contributes a catalog component, `NoteEditor` (CodeMirror), to the `catalog` point and a view placing an A2UI surface with it, preferring the right zone.

Notes also opens an extension point in its client aspect, `org.statewalker.notes/actions`. Each extension's `{ title }` becomes a button in the notes view. The button calls the extension's reference with `{ notes: [{ text }] }` and shows the `{ message }` it answers. The view reads the point through the client API's `points`, which the shell backs with the kernel's owner context while notes' client aspect is active. Notes also has a `list-notes` command, offered through MCP (so also over HTTP at `commands/list-notes`), and a `count-notes` command, offered over HTTP at `notes/count` only (statewalker/statewalker-root#260).

Where server halves run, the shell also installs `system.tasks` as a core fragment, its queue in its own fragment DO (statewalker/statewalker-root#409). `scripts/core-fragments.mjs` lists the core fragments with a server half. `build.mjs` bundles them for the shard pool, and `launch.mjs` runs them on Node and wrangler beside the app's own. The page's runners hold 10 s leases, so a task whose page was closed or reloaded runs again within seconds.

`notes-export` is not in the baseline. The user installs it from the app's catalog (`archives/index.json`) in system.fragments' Fragments view, after the consent screen (statewalker/statewalker-root#261). It requires notes, and contributes:
- an "Export" action on notes' `actions` point;
- an `export-notes` command, offered to agents as a write;
- an entry in the Notes menu;
- an Exports view with its activity bar entry;
- `export-slowly`, exposed as a task: the notes one by one (`delay_ms` each, 500 ms by default) with progress after each, deduplicated by the task's id in its DO. The Exports view starts it ("Export as a task"), follows its job log after the last stamp it showed (kept over reloads), shows the reply, and cancels it.

Its server half is a fragment DO that keeps every export, each stamped with the version that made it; `GET /exports` also answers the version the server half runs.

**Upgrades** (statewalker/statewalker-root#262). The catalog also offers later versions of notes-export, each in `fragments/notes-export/upgrades/<version>/`: only the root files that differ (`fragment.jsonc`, `wrangler.jsonc`, whose `main` is the fragment's own code and whose `FRAGMENT_VERSION` says which version runs):

| Version | Migration | What the upgrade shows |
| --- | --- | --- |
| 0.1.0 | v1 creates `ExportsFragment` | the catalog's own |
| 0.2.0 | none | rolled back to 0.1.0 at will |
| 0.3.0 | v2 renames `ExportsFragment` to `ExportsArchive` | the exports kept; no rollback once it has run |
| 0.4.0 | v3 deletes `ExportsArchive`, with its exports, and creates `ExportsLedger` | stops at a confirmation naming the class |

The user upgrades it in system.fragments' Fragments view ("Upgrade to <version>…", then the upgrade screen listing the migrations and whether a rollback stays possible). The kernel deactivates notes-export, swaps its archive, runs each migration it brings (the shell's `migrateServerHalf`: the server half made to run the new archive on its host, which applies the tag's Durable Object class changes there) and activates it again; its client code is then loaded from the new version's archive (`archives/<id>@<version>/`). Every archive installed or upgraded to is kept in the profile (`archives/<hash>`), so a reload installs again the version the profile records, its rollback still offered.

**Migration and rollback note.** A Durable Object class migration runs once per tag on each host. The kernel records the tags applied in the profile (`migrations/<id>`) and asks the host for each tag once; the host (CellB, from 0.21.0) applies the class changes when it loads the server half, and records the tags with the fragment's data, so a reload, a host restart or another shard runs none again. A tag that does not apply on the host (CellB reports it in `unsupported` as `migrations[<tag>]`) fails the upgrade, recorded as a failed migration. A rollback is offered only while the upgrade has run no migration: once one has, the data has changed for the new version, and the rollback is refused with that reason. The browser's shard pool cannot delete a deleted class's storage: its objects become unreachable and stay in OPFS (CellB says so); Node deletes them. An upgrade or a rollback reaches every open tab of the app, without a reload (statewalker/statewalker-platform#131). The tabs share the profile, so the record of the archive a fragment runs (`fragments/<id>`) is one. Once the operation has settled in the tab that ran it, that tab says so on a BroadcastChannel (`src/tab-signals.ts`, topic `fragment-archive`). Each other tab brings its kernel to the recorded archive (`kernel.follow`): its client half is deactivated and activated again, as in a live upgrade, and its server half follows. It runs no migration and asks no host swap again: the profile already records both, and the host already runs the version. A rollback is followed too, the record being authoritative. A tab that cannot follow (the new archive does not load) shows the fragment failed with the reason. The browser's shard pool runs the newest copy any tab added, so a tab never adds or changes one whose archive the profile does not record: a tab that has not followed yet leaves the pool alone, and cannot roll the other tabs back. In the `browser` launch configuration, an app fragment with a server half is activated only once that half loads in the shard pool. If it cannot load, the fragment is failed with the reason, and a retry tries again, starting the pool afresh when its start failed (`BootOptions.serverHalf`). The pool starts before client activation (`BootOptions.started`), and the wait is limited to 30 s.

`lunora-todos` is not in the baseline either (statewalker/statewalker-root#532, a prototype): [Lunora](https://github.com/anolilab/lunora)'s todo-app, pinned, as a fragment ([its README](fragments/lunora-todos/README.md)). Its server half is the Lunora Worker behind its fragment DO; its Todos view renders the todos with `@lunora/react` against `/fragments/org.statewalker.lunora-todos`, and a todo added in one tab shows in the others live, over a WebSocket through the fragment DO (`servers.of(id).WebSocket` in the client API). Each Lunora procedure is a command generated from the app's OpenAPI document; `todos:list` needs no input, so the palette offers it. The build runs `lunora codegen` and the fragment's `generate.mjs` first. Sockets reach server halves under `browser` (the router ServiceWorker hands them to the shard pool), `node` (the app's server bridges the upgrade to the fragment host) and `wrangler` and `celld` (the app's server opens a socket to the server half's dev server, carrying the launch's secret, and bridges it, statewalker/statewalker-platform#121), from this app's pages only, with the checks of a forwarded request. In the browser, a socket open while another tab joins the shard pool stops receiving (a CellB gap): `tests/lunora.e2e.test.ts` opens both tabs before their views.

The application's default layout (`application.json`'s `layout.open`, given to the workbench as the host's default layout by `applicationLayouts` in `src/boot.ts`) opens the notes view in the centre, in every device mode. The workbench shows the device mode of the window's width and keeps each mode's layout in the profile once the user changes it. Which layout shows: the views the URL names (`#?views=`), else the current mode's saved layout, else the default layout.

## How to run it

From the repository root, after `pnpm install`:

1. `pnpm --filter @statewalker/notes.app... run build`: builds the app and the packages it uses into `apps/notes/dist/`.
2. `pnpm --filter @statewalker/notes.app start`: serves `dist/` on http://127.0.0.1:4173/ (`PORT` or `--port` changes it), with the fragments' server halves running in the browser. The launch configurations (`scripts/launch.mjs`, statewalker/statewalker-root#259) say who serves them at `/fragments/{id}/…`:
   - `start:browser` (what `start` runs): CellB in the page's origin. A ServiceWorker (`fragments-sw.js`, CellB's router) sends `/fragments/{id}/…` to a pool of shard workers the tabs share (`fragment-shard.js`), each running every server half on SQLite WASM in OPFS.
   - `start:node`: CellB on Node, one fragment host (`createFragmentHost`) holding every server half, its data under `--data <dir>` (memory by default).
   - `start:wrangler`: `wrangler dev`, one per server half, its Worker routing `/fragments/{id}/…` to its fragment DO; the app's server forwards to it.
   - `start:celld`: `celld dev`, the same way, one per server half (statewalker/statewalker-root#279). Each server half is bundled by wrangler (`deploy --dry-run`) into a folder of the launch's state, with a `wrangler.json` naming the bundle, where celld also keeps its data (`.celld/`). celld is at `CELLD_BIN`, else `~/.cache/celld/celld` (the release cellb pins, 0.6.3: `https://github.com/denoland/celld/releases`).

   **Versions** (statewalker/statewalker-root#262, #543). Under `node`, `wrangler` and `celld`, the server runs the version of a server half the page's kernel has installed: the page asks for it on each activation and each migration (`POST /_launch/fragments/<id>/version` `{ version }`, answered only to this app's pages with `{ version, unsupported }`), and the host swaps it in from the fragment's folder or its `upgrades/<version>/`, its data kept. It remembers the version each runs in `<data>/versions.json` (`wrangler` and `celld`: in their state folder), so a restart runs the version its data was migrated to. It refuses (409) a version lacking a migration its data has had, whoever asks (a stale page, another device's profile): no rollback after migrations through the host either. Each runtime applies the Durable Object class migrations the new version brings its own way (`scripts/dev-migrations.mjs`):
   - `node`: CellB applies them as it loads the server half, once per tag.
   - `wrangler`: `wrangler dev` ignores `migrations` and keeps a class's storage under the class's name, so the launch applies them to that state while the server half is stopped. A renamed class's objects move to the new name; it carries over the fragment DO (`idFromName(<fragment id>)`) and refuses (409) a rename that would lose other objects. A deleted class's objects are deleted.
   - `celld`: celld 0.6.3 applies `new_sqlite_classes` only, and `celld dev` refuses to start a project whose migrations rename or delete classes (statewalker/cellb.dev#182). `launch.json` says so (`classMigrations`), and the upgrade screen refuses a version bringing such a migration, naming it (notes-export 0.3.0 and 0.4.0). The host refuses it too (409). An upgrade with no migration, or with new SQLite classes only, and its rollback, work.

   Under `node`, `wrangler` and `celld`, the launch can disable a server half (`setEnabled(id, false)`): the app's server, or CellB's fragment host on Node, answers 503 without waking its DO.

   Under `node`, `wrangler` and `celld`, the app's server answers `/fragments/…` only to this app's pages. It refuses a request a browser marks as cross-site (`Sec-Fetch-Site`) and one whose `Host` is not `127.0.0.1`, `localhost` or `[::1]`, which blocks DNS rebinding (403). It also refuses a POST whose body type another site could send without a preflight: `text/plain`, a form type, or no type at all (415, statewalker/statewalker-kernel#76). Under `wrangler` and `celld`, each server half's own dev server port answers only what this server forwards, which carries the launch's secret (`LAUNCH_SECRET`). A page that finds a Worker's port reaches no DO (403, statewalker/statewalker-kernel#78).

   "Remove with data" of a fragment with a server half deletes its DO data on every host. In the browser this is the shard pool's storage. Under `node` and `wrangler` the shell asks the app's server (`POST /_launch/fragments/<id>/data/remove`, answered only to this app's pages). The server removes the server half with its data and starts it again empty: `FragmentHost.remove(id, { withData: true })` on Node, or the fragment's persisted state on wrangler. A host that cannot refuses, and the kernel keeps the fragment's record (statewalker/statewalker-kernel#73). Without `--data`, `wrangler` keeps its state in `apps/notes/.wrangler/launch-state/` (gitignored), across runs.

   **Placement** (statewalker/statewalker-root#263). Where each server half is served is the route table in the profile (`routes`: `{ "<id>": { "host": "url:<base>" } }`; unlisted fragments are `local`, the app's own server). Client halves keep calling `<base>fragments/{id}/…`, and the page sends each request to the fragment's home (`src/placement.ts`, `window.placement`). A Move takes a fragment's server half, with its DO data, to another `node` host: `await placement.move("org.statewalker.notes", "url:http://127.0.0.1:4174/")`. It runs these steps, and each host does its own part under `/_launch/` (`scripts/placement.mjs`):
   1. The new host installs the same version, disabled, or refuses, giving the version it offers or the bindings it lacks.
   2. The fragment is disabled here.
   3. Its data is exported with a hand-over, so it cannot run here again.
   4. The data is imported there, and the fragment is activated there.
   5. The route switches.

   A Move supports `node` ↔ `node` only (statewalker/statewalker-platform#112). Before step 1 the page asks both hosts' `/_launch/host.json`, and a host that does not say `placement: true` is refused, with nothing installed, disabled or exported anywhere: the reason names that host and its launch configuration (`http://127.0.0.1:4174/ (wrangler) cannot take part in a Move: only node hosts do`). The `wrangler` and `celld` launches describe themselves with `placement: false` and answer every placement step with a 501 saying why, for a page that skips the check; a `browser` launch has no host description, so a Move away from its shard pool is refused the same way. Moving data to or from `celld`, `wrangler` or `browser` would be a separate enhancement.

   The source keeps its data, handed over, until `placement.confirm(id)` deletes it. `placement.rollback(id)` runs the source again on that data, switches the route back and deletes the copy. `placement.setRoute(id, host)` changes a route without moving data, and is refused once the fragment has data at its home. A Move copies data without transforming it. The host it goes to lets this app's pages in with `allowOrigins` (`launch("node", { allowOrigins: ["http://127.0.0.1:4173"], fragments: [] })`), which adds CORS and answers its preflights; every other origin is still refused.

   Without step 1, every launch configuration exits with `apps/notes is not built: run \`pnpm --filter @statewalker/notes.app... run build\` from the repository root first` (or the same for `@statewalker/kernel.core` when only the packages are missing).

   The configurations share an origin when they run on the same port. A `browser` launch leaves `fragments-sw.js` registered there. The page of a `node` or `wrangler` launch unregisters it and loads once more, because a page that worker controls would get `503 cellb: the project has no tab running it` for every `/fragments/…` request.

   **Discovery and the endpoints** (statewalker/statewalker-root#260). Every launch configuration serves:
   - `/.well-known/host.json`: the host's runtime (`cellb-browser`, `cellb-node` or `wrangler`), its version, the bindings it supports, its limits (a browser's storage quota) and the platform's version and offered bindings;
   - `/fragments/{id}/.well-known/openapi.json`: the fragment's command catalogue, built into its archive (`archives/<id>/openapi.json`), served without reaching its server half;
   - `/fragments/.well-known/index.json`, `http`-exposed command paths (`POST /fragments/org.statewalker.notes/notes/count`), `/fragments/{id}/.well-known/mcp` and `/.well-known/mcp`.

   The last group depends on the caller, whose capability is `Authorization: Bearer <token>` (one the page issues: `platform.security.issue({ kind: "peer", id }, { permissions: ["tools.use:org.statewalker.notes/count-notes"] })`, with `platform.security.setPolicy(...)` allowing the command). Commands' handlers run in the page and system.security's key lives there, so the host relays these requests to an open page of the app, which answers from the bus (`src/endpoints.ts`): on `browser` the ServiceWorker posts them to a page, on `node`, `wrangler` and `celld` the server sends them down the event stream the page holds (`GET /_launch/endpoints`) and takes the answer back (`POST /_launch/endpoints/<id>`). With no page open they answer 503. The server pings each page down its stream every second, and the page acknowledges every event it receives (`POST /_launch/endpoints/<id>/received`). A page silent for 3.5 s is dropped, whether or not its socket was seen to close, so a page that has gone leaves within 5 s (statewalker/statewalker-platform#134). A request it never received goes to the next open page, once, else answers 503. One it received answers 503 (it may have run), not after the 30 s an open page has to answer (`scripts/relay.mjs`). Nobody answers approvals in this shell yet, so a call the policy asks about is refused.

   Each takes `--peer-id <id>`: `/peers/<id>/fragments/{id}/…` then answers as `/fragments/{id}/…`, and `/peers/<id>/.well-known/…` as `/.well-known/…`. The page reads which one runs from `launch.json` (`window.launch`); the built `dist/launch.json` says `none`, so a plain file server runs no server halves.
3. `pnpm --filter @statewalker/notes.app test`: the browser tests, against `dist/` (build first), but those of the server halves on each runtime. `pnpm --filter @statewalker/notes.app test:runtimes [browser|node|wrangler|celld …]` runs those (`tests/fragments.e2e.test.ts`, `tests/tasks.e2e.test.ts`, `tests/remove-data.e2e.test.ts`, `tests/lunora.e2e.test.ts`, `tests/upgrade.e2e.test.ts`, `tests/upgrade-tabs.e2e.test.ts`, `tests/move-hosts.e2e.test.ts`) on the runtimes named, else on every one that can start here; `tests/runtimes.ts` picks them (`NOTES_RUNTIMES`). CI runs them once per runtime, each its own job (`runtime (<name>)`, statewalker/statewalker-root#279). They need Chromium for the pinned `playwright`: `pnpm --filter @statewalker/notes.app exec playwright install chromium` once, if it is not there.
4. `pnpm --filter @statewalker/notes.app tour`: a guided tour for demos and reviews (`scripts/tour.mjs`). It starts the built app on a fresh `node` host (server halves on CellB Node, data in memory), drives Chromium through 22 states and saves a screenshot of each in `tour/` (gitignored; `--out <dir>` changes it, `--scale 1` halves their size). The states, in order, are `STATES` in the script: the chrome around notes (menus, the dialog, the notification, the palette, the context menu), notes-export installed live through the consent screen with its action on notes' `actions` point and its export run as a task, settings, French, an A2UI surface updated as an agent would and popped out, the vault, the brand in dark, notes-export disabled, and the phone and tablet modes. `tests/tour.e2e.test.ts` runs it.

`window.platform` holds the kernel, the command bus, the workbench model, the A2UI model, the profile store, system.host's services (`host.services`, `host.provider(kind)`), the settings model (`settings`), the vault (`vault`: its state, and its secrets once unlocked), the lifecycle slots (`slots.installed`, `enabled`, `active`) and system.l10n's model (`l10n`: `setLocale`, `locales()`), for the console and the tests. `localStorage.clear()` and a reload give a fresh profile.

## What the tests show

`tests/notes.e2e.test.ts` (seam 2) opens the built app in Chromium:

| Test step | Feature |
| --- | --- |
| The notes view appears in a dockview panel titled "Notes" | A client-only fragment installed at run time contributes a view to system.workbench's `views` point; the app's default layout opens it; its component loads lazily through the extension's reference |
| Typing a note and pressing "Add note" lists it | The view calls `org.statewalker.notes/add-note` through the client API (`@statewalker/client.core`) on system.commands' bus; the handler is the command extension's lazy reference |
| `window.platform.commands.call("org.statewalker.notes/add-note", ...)` lists the note and returns `{ count: 2 }` | The same command on the bus, with its input and output checked against the OpenAPI schemas |
| The import map lists React, react-dom, dockview, shadcn and the client API; each is fetched once; one react-dom renderer registers | The shared modules: one copy each for the shell and every fragment |
| Every bare import of the notes bundle is a key of the import map | Fragment client bundles leave the shared modules external |
| `kernel.disable("org.statewalker.notes")` removes the panel, the command (`unknown-command` afterwards) and the fragment's stylesheet, leaving the workbench | Removal repair: a disabled fragment's view closes, its command leaves the bus and its client aspect deactivates; nothing else changes |
| `kernel.enable("org.statewalker.notes")`, then opening its view: the command is back, the stylesheet linked, the view styled (`m-4`, from the fragment's own CSS) | A fragment resolved after boot gets its client aspect activated by the shell |
| The notes view's margin is 16px from the first load | Prebuilt CSS per fragment, linked while its client aspect is active |

`tests/chrome.e2e.test.ts` (seam 2) drives the chrome:

| Test step | Feature |
| --- | --- |
| Notes → New note… in the menu bar opens the "New note" dialog; answering adds the note | The menu bar (shadcn `Menubar`) from the `menus` point; the command runs through the bus |
| Right-click on the notes view → New note…; the tab bar's "View actions" → New note… | A view's context menu (`ContextMenu`) and tab menu (`DropdownMenu`), entries filtered by `when: view == org.statewalker.notes/notes` |
| Ctrl+Shift+P lists "New note… Ctrl+Alt+N" but not "Add a note"; typing "new" and Enter runs it | The command palette (shadcn `Command`): every command the chrome can run (no input needed) by its l10n label, with its keybinding |
| Ctrl+Alt+N opens the dialog | Keyboard shortcuts: system.workbench's keybinding registry over system.commands' `keybindings` point |
| Ctrl+Alt+N typed in the notes field keeps the text and opens nothing; an AltGr+N keydown (ctrl, alt and the AltGraph state, a Polish ń) runs nothing, the same keydown without AltGraph opens the dialog | A text field keeps the chords that may type text, unless the binding's `when` asks; AltGr keys are never chords |
| The "Notes view" status item shows while the notes view is active, leaves when it closes, returns when the activity bar reopens it | The chrome's context (`activeView`, `inputFocus`) reaches the status bar's and menus' `when` |
| The status bar's "New note" runs it; the activity bar's "Notes" reopens the closed view | The `statusbar` and `activitybar` points |
| Cancel, then Escape, add nothing; Enter adds "Water the plants" and a "Note added" notification shows it; its Undo removes the note | Dialogs and notifications declared on the `dialogs` and `notifications` points, raised through the client API (`dialogs.show`, `notifications.show`); the user's answer reaches the fragment |
| `workbench.execute("org.statewalker.notes/add-note")` (no text, as the chrome runs commands) raises "Add a note failed" (`data-severity="error"`, from `system.workbench`) | A failing command run from the chrome raises the workbench's own notification, rendered by the same component as every fragment's |
| With the notes bundle held back, the Notes menu (with Ctrl+Alt+N), the status bar item, the activity bar entry and the keybinding are there while the view still loads; Ctrl+Alt+N then opens the dialog once the bundle arrives | Static contributions come from the registry, before the contributor's code loads |
| After `kernel.disable("org.statewalker.notes")`, no Notes menu, status bar item, activity bar entry, keybinding or palette entry is left, and Ctrl+Alt+N does nothing | Contributions leave with their fragment |

`tests/application.e2e.test.ts` (seam 2) checks the application definition, each test in a new browser context, so from a fresh profile:

| Test step | Feature |
| --- | --- |
| With the system in light, the bar above the workbench shows the logo and "Notes", the title is "Notes", the root has no `.dark`, `--primary` and `--background` are the brand's light values, and the notes view's "Add note" button and the page's background are those colours | The application's brand (`application.json`) set by system.appearance as the shadcn tokens, the single theme source the fragments' prebuilt CSS reads |
| With the system in dark (`colorScheme: "dark"`), the root has `.dark` and `--primary`, `--background` and `--card` are the brand's dark values; the notes card is the dark card colour | Branding in dark, following `prefers-color-scheme` |
| `appearance.setMode("dark")` in a light system shows the dark tokens; `setMode("system")` goes back to light | The user's choice over the system's |
| A fresh profile: `firstRun` is true, both baseline fragments are enabled, the notes view is open in a tab titled "Notes"; after a reload, `firstRun` is false and the notes view is back | Baseline fragments installed on first run; the default layout; the profile restoring what it recorded |
| A profile recording `org.example.gone`, which the app does not serve: the reload boots, with the baseline installed, and the record is gone | A recorded fragment no longer served is forgotten, not fatal |
| `kernel.remove("org.statewalker.notes")` is refused (a baseline fragment) and the view stays; `kernel.disable` closes it; after a reload notes is installed but not enabled (surfaces still enabled) and no notes view opens; enabling it brings the view back | Baseline fragments can be disabled, not removed (`KernelOptions.baseline`); the enabled state is kept in the profile |

`tests/fragments.e2e.test.ts` (seam 2) runs the notes fragment's server half in each launch configuration, `browser`, `node`, `wrangler` and `celld` (statewalker/statewalker-root#259, #279):

| Test step | Feature |
| --- | --- |
| The page posts a note to `/fragments/org.statewalker.notes/notes` (201) and reads it back; an empty one is refused (400); after a reload the note is still there | The notes fragment's server half (`wrangler.jsonc`, `server/index.js`): one fragment DO at `idFromName("org.statewalker.notes")` keeping notes in SQLite, the same project on CellB in the browser, CellB on Node and `wrangler dev` |
| Ctrl+Alt+N, a note, Enter: the view lists it, the DO has it, and a reload lists it again; Undo on a second note's notification takes it out of the view and the DO | The client half reaches its own server half through the client API's `servers.of(id)` (statewalker-root#436): the notes are kept in the fragment DO (`DELETE /notes/<id>` for Undo). With no server half (`launch.json` `none`) they stay in memory, as the other tests run them |
| With the server half disabled (the pool's `disable`, or the launch's `setEnabled`), "Add note" shows the error, its cause (`503 … disabled`) included, and the shell keeps running commands | A server half that answers an error is shown in the view, never a crash |
| `/fragments/org.example.nope/…` answers 404 | A fragment the host does not have; in the browser the ServiceWorker answers it itself |
| `/peers/peer-self/fragments/org.statewalker.notes/notes` lists what `/fragments/…` lists | `/peers/{self}/…` equals `/fragments/…` |
| Browser: `kernel.disable("org.statewalker.notes")`; the others: the launch's `setEnabled`. Three posts answer 503; enabled again, the notes are as before | A disabled fragment answers 503 without waking its DO: in the browser the shard pool follows the kernel's fragments (`src/fragment-servers.ts`) and the router answers from the tabs' fragment table |

`tests/surfaces.e2e.test.ts` (seam 2) opens the surfaces demo's view in Chromium:

| Test step | Feature |
| --- | --- |
| The view shows a surface whose `NoteEditor` is bound to `/doc/text` | A catalog component from a fragment (`defineComponent`, its CodeMirror view a lazy chunk), placed by an A2UI 1.0 surface, validated strictly |
| Typing reaches `/doc/text` in the surface's data model | Two-way binding: the view writes back to its bound path |
| An agent's `updateDataModel` built from the data model prepends a line: the same editor shows it, typing goes on after the user's text, and undo takes back only the user's typing | An editable component keeps its cursor and undo history when the surface updates |
| "Pop out" docks the surface in a tab titled "Trip notes" and leaves a placeholder inline; "Back inline" brings it back, the typed text kept | Surfaces pop out into the workbench's dock and back, by the user |
| `system.workbench/open-surface` on the bus docks it; closing its tab brings it back inline | The workbench's command; the user closing the dock's panel |
| The agent deletes the docked surface: its tab goes | A removed surface leaves the dock |
| An agent's surface placing `Html` with an `onerror` attribute is refused, and nothing is kept | Strict validation, fail-closed |

`tests/host.e2e.test.ts` (seam 2) uses system.host's services, in a browser context granted the clipboard permissions:

| Test step | Feature |
| --- | --- |
| A note's Copy button puts its text on the clipboard (read back with `navigator.clipboard.readText`); `host.provider("clipboard")` is `undefined` | A fragment's view reaches the clipboard through the client API's `host`; no fragment contributes one, so the host's own (the browser's) answers |
| Opening the surfaces view writes `#?views=...` with both views; after a reload both are open again, in that order | The shell keeps the open views in the URL state (`src/url-layout.ts`) and restores them from it |
| Loading `#?views=org.statewalker.surfaces%2Fsurfaces` opens only that view, not the default layout; changing the hash to name the notes view opens it and closes the other | A link restores a view; a navigation to another URL state reaches the layout |

`tests/remove-data.e2e.test.ts` (seam 2, node, wrangler and celld) shows that a plain removal keeps notes-export's DO data, which a reinstall finds, and that "remove with data" deletes it. The host's endpoint answers only the app's pages.

`tests/discovery.e2e.test.ts` (seam 2, on browser, node and wrangler) covers #260. On `node` and `wrangler` the requests come from the test process, as a peer's would, MCP through the official client (`@modelcontextprotocol/sdk`); on `browser`, from the page:
- `openapi.json` lists notes' commands with their exposures, also under `/peers/<self>/`, and is still served while the server half is disabled (its DO answering 503); an unknown fragment's is 404;
- `host.json` names the runtime, its version, `durable_objects` among the supported bindings, the platform's version, and `host-jobs` on `node`;
- the index needs a capability (401) and lists only notes, the fragment the capability grants commands of;
- `count-notes` and `list-notes` answer over HTTP with a capability, `add-note` (granted, not exposed) does not (404), and nothing answers without one (401);
- at both MCP endpoints a client lists only `list-notes` and calls it; `count-notes` and `add-note` are no tools; a capability granting only `count-notes` lists nothing and its call of `list-notes` is refused (`forbidden`);
- on `node` and `wrangler`, with no page open, what needs a page answers 503 and `host.json` still answers. One request answers 503 within 6 s of the only page closing, and of the only page going silent with its stream open (paused in the debugger), not after the relay's 30 s (statewalker/statewalker-platform#134). `tests/relay.test.ts` checks the relay with fake pages and timers: a silent page is dropped within 5 s, a request it never received reaches another page, one it received is not sent again, and a page answering after 8 s is still answered.

`tests/move.e2e.test.ts` (seam 2, two node hosts) covers #263:
- notes moves with its data to a second host, and the view reads and writes it through `<base>fragments/<id>/`;
- the source keeps its data, handed over, so it cannot be enabled;
- a rollback runs the source again on that data, and a confirmed Move deletes it;
- a Move to a host offering another version is refused, as is a route change on a fragment with data and a page of an origin the second host does not let in.

`tests/move-hosts.e2e.test.ts` (seam 2, `wrangler`, `celld` and `browser`, each with `node` hosts) covers #112: a Move to a `wrangler` or `celld` host, or from a page served by one or by `browser`, is refused before any step with a reason naming that host; the node host gets no copy and the source still serves the notes. The `wrangler` and `celld` launches answer `host.json` with `placement: false` and a step with 501.

`tests/move-tasks.e2e.test.ts` (seam 2, two node hosts) covers #410: with notes-export moved to a second host, a task published from the first is served in the second host's queue and its reply comes back; the first host's wildcard subscription never sees it; once the home is down, the publish fails (`unreachable`) with nothing queued on the first host.

`tests/host-jobs.e2e.test.ts` (seam 2) covers #411:
- **node:** the jobs-demo fragment (`fragments/jobs-demo`, which requires the `host-jobs` binding) runs its `count` script through a task-exposed command, and the job log holds its lines, then `done`. Cancelling `wait` terminates its process group (SIGTERM, then SIGKILL for a child that ignores SIGTERM) and ends the job `cancelled`. A script outside the archive is refused.
- **browser:** the install is refused, naming the missing binding.

The `node` configuration offers the binding (`launch.json`'s `bindings`) and runs `@statewalker/host-jobs.node` over its own system.tasks queue, taking each script from the fragment's built archive (`dist/archives/<id>/scripts/`).

`tests/tasks.e2e.test.ts` (seam 2, on browser, node, wrangler and celld) covers #409:
- the task, started from the Exports view, is followed over a reload with no log entry read twice, and its reply shows;
- its export is made once;
- a cancelled run ends as cancelled;
- a task waiting while its fragment is disabled is processed after a restart of the host (Node and wrangler: the same data and port; browser: every tab closed).

`tests/notes-export.e2e.test.ts` (seam 2, launch `browser`) covers #261's acceptance criteria for notes-export:
- the consent screen lists everything it asks for, and declining installs nothing;
- installed, its action, command, menu entry and view work;
- removed, they all go while notes and the other fragments stay;
- a plain removal keeps its DO data, which a reinstall finds, and "remove with data" deletes it;
- when its server bundle fails to load, it is shown failed with the reason while notes keeps working, and a retry makes it active.

`tests/upgrade.e2e.test.ts` (seam 2, on browser, node, wrangler and celld) covers #262 and #543:

| Test step | Feature |
| --- | --- |
| notes-export 0.1.0 installed and an export made; "Upgrade to 0.2.0…" shows from 0.1.0, no migration, a rollback possible; upgraded, the server half answers 0.2.0 with the earlier export, and a new export is stamped 0.2.0 | A live upgrade: deactivate, swap, activate on the host running the server half; the new version works with its data |
| After a reload 0.2.0 still runs, and (node, wrangler, celld) after a restart of the host on the same data; "Roll back to 0.1.0" brings 0.1.0 back with both exports, and no rollback is left | The archive upgraded to and its rollback kept in the profile; the host runs the version it swapped in; a rollback before any migration |
| Upgraded to 0.3.0 (v2 renames the class): the export kept; no rollback offered, the reason shown, and `fragments.rollback` refused with it | No rollback after a migration |
| (node, wrangler) The host refuses (409) a page asking it for 0.1.0, before and after a restart on the same data | No rollback after a migration through the host either |
| `migrations/<id>` is `{ applied: ["v1", "v2"] }` after the upgrade, a reload and (node, wrangler) a restart of the host on the same data, the export still there, and no `unsupported: migrations[…]` from CellB on the page, its shards or the host | A DO class migration runs once per tag on each host |
| From 0.3.0, "Upgrade to 0.4.0…" (v3 deletes `ExportsArchive`): a confirmation names the class; Cancel keeps 0.3.0 and its export; confirmed, 0.4.0 runs with no exports | An upgrade deleting classes stops at a confirmation; declining keeps the old version and its data |
| On celld: "Upgrade to 0.3.0…" and "Upgrade to 0.4.0…" list the host's refusal, naming `v2 (renamed_classes)` and `v3 (deleted_classes)`, and offer no Upgrade; asked anyway, the host refuses (409) and keeps 0.1.0 with its export | A host refuses a migration its runtime cannot apply, saying why, and nothing changes |

`tests/upgrade-tabs.e2e.test.ts` (seam 2, on browser and node) covers statewalker/statewalker-platform#131 with two tabs of one browser context:

| Test | What it shows |
|---|---|
| notes-export 0.1.0 open in tabs A and B; upgraded to 0.2.0 in A: B runs 0.2.0, its server half answers 0.2.0 and its Fragments view offers the rollback, without a reload; rolled back in A: B goes back to 0.1.0; upgraded again, a third tab boots at 0.2.0 | Other tabs follow an upgrade and a rollback live (`kernel.follow` on a `fragment-archive` signal) |
| Upgraded to 0.3.0 (migration v2) in A: B follows, `migrations/<id>` is `{ applied: ["v1", "v2"] }` from both tabs, no `unsupported: migrations[…]` anywhere, and B shows why there is no rollback | The tab that follows runs no migration again |
| Browser: after A upgrades and B follows, a secret entered in B (which loads B's copy of the server half again) leaves it answering 0.2.0 | The shared shard pool keeps the recorded version |
| Browser: B stops hearing the other tabs (`window.tabSignals.close()`), so its kernel stays at 0.1.0; a secret entered in B leaves both tabs answering 0.2.0 | A tab that has not followed never pushes an older archive to the pool |

`tests/fragments-manager.e2e.test.ts` (seam 2) drives system.fragments' manager view, each test in a fresh profile. It covers an archive uploaded from a file: declined, then installed, with its command and settings page live. It covers an archive refused for its platform and an unmet requirement, with the reasons shown. It covers a cascading disable that lists the dependents first, a removal that keeps the data and one that deletes it after confirmation, and the refused removal of a baseline fragment. It also turns system.agents off: notes' view and commands work, and a reload keeps it off (statewalker/statewalker-root#271).

`tests/settings.e2e.test.ts` (seam 2) drives system.settings, each test in a fresh profile:

| Test step | Feature |
| --- | --- |
| The activity bar's "Settings" opens the settings view with a "Notes" page showing the defaults ("Order added", Copy buttons on); picking "Alphabetical" and unchecking "Show Copy buttons" re-sorts the notes view and hides its Copy buttons; localStorage holds `settings/org.statewalker.notes` as `{ version: 1, values: { sort, copyButtons } }` | A fragment's settings page declared statically on the `settings` point, rendered with shadcn controls from its schema; the fragment follows its own values through the client API (`settings.of(id).observe`); values kept in system.profile |
| After a reload the notes sort alphabetically and the page shows "Alphabetical"; "Reset to defaults" brings back "Order added" and the insertion order, and the key leaves localStorage | Values survive a reload; defaults from the schema |
| `kernel.disable("org.statewalker.notes")` removes its page ("No fragment has settings."); enabling it brings the page back with "Alphabetical" | A disabled fragment's settings page disappears; its values are kept |
| A fragment installed at run time with a page: a value typed is stored, one its schema refuses (too long) shows an alert and is not stored; `kernel.remove` drops the page and keeps the value, a reinstall shows it again; `remove(id, { withData: true })` deletes its key, and the notes' values stay | Values are validated before they are stored; kept on removal unless removed with data (the shell's `removeData` calls system.settings') |
| `l10n.setLocale("fr")`: the page "Bloc-notes", "Trier les notes par" showing "Ordre alphabétique", "Afficher les boutons Copier", "Rétablir les valeurs par défaut", the activity bar's "Paramètres"; picking "Ordre d'ajout" stores `added`; back to English, "Order added" | Settings labels through system.l10n, under keys derived from the page (`settings.title`, `settings.<key>.title`, `settings.<key>.enum.<value>`), switched live; values are not texts |

`tests/vault.e2e.test.ts` (seam 2) drives system.profile's vault, each test in a fresh profile, the app served on `localhost` (WebAuthn refuses IP addresses):

| Test step | Feature |
| --- | --- |
| The activity bar's "Vault" opens the vault view; a password typed twice creates the vault (PBKDF2 at 600 000 iterations); a secret put through `platform.vault.secrets(...)` reads back; no localStorage item or IndexedDB value holds the secret, its name or the password; after a reload the vault is locked, a wrong password says "Wrong password.", the right one unlocks; "Lock" locks | Password unlock; nothing in clear; locked by default after a reload |
| Created with "Remember on this device": after a reload it is unlocked, IndexedDB holding one non-extractable AES-GCM `CryptoKey`; "Forget on this device" empties it, and the next reload is locked | The remembered key unlocks after a reload and can be forgotten |
| With Chromium's virtual authenticator (DevTools protocol, PRF on): "Add a passkey" with the password registers one credential; after a reload "Unlock with a passkey" unlocks | Passkey unlock through WebAuthn PRF |
| With `indexedDB` throwing (an init script): the app boots; creating with "Remember on this device" unlocks and says the key could not be remembered; after a reload the vault is locked and the password opens it | The vault never depends on IndexedDB: the remembered key is a convenience |
| The record replaced by text that is not JSON, or given `version: 2`: after a reload the view says why ("not readable", "version 2"), offers nothing that writes, `unlock` and `create` throw `VaultUnavailableError`, and after another reload localStorage holds the same bytes | A corrupt vault or one of an unknown version stays locked, says why, and is never written over |

`tests/secrets.e2e.test.ts` (seam 2, `browser`, `node`, `wrangler` and `celld`) covers fragment secrets (statewalker/statewalker-root#265, statewalker/statewalker-platform#103, #111). notes-export declares `EXPORT_SIGNING_KEY` on system.profile's `secrets` point, and its server half signs each export with it (HMAC-SHA-256), so the test checks the binding without the key leaving the server half:

| Test step | Feature |
| --- | --- |
| Installed (its consent screen lists "Export signing key" under secrets, checked in `tests/notes-export.e2e.test.ts`), an export has no signature | No key, no binding |
| Settings shows notes-export's secrets card, "Not set"; the key typed and saved: "Set", the field emptied; the next exports are signed with that key; no localStorage item holds it | A secret entered in settings reaches the server half as an env binding: the shard pool loads it again with the fragment's own secrets as `vars` (`src/fragment-servers.ts`) |
| The key cleared: exports are unsigned; another key set: signed with it; then `platform.vault.lock()`: exports are unsigned again, and the card says to unlock the vault | A cleared secret or a locked vault gives no bindings |
| `node`, `wrangler`, `celld`: the export made before the key is still listed once the server half has the key | Its data is kept when it is loaded again with its secrets |
| `node`, `wrangler`, `celld`: no file under the launch's `--data` or a temporary folder the launch or its runtime made holds either key, while it runs and after it stops, and nothing it logs holds one | Secrets never reach disk or logs in clear |
| `node`, `wrangler`, `celld`: `POST /_launch/fragments/<id>/secrets` refuses another site and a rebound name (403), a `text/plain` body (415), an unknown fragment (404) and a malformed body (400); its answer names the bindings, never their values; an `x-launch-key` sent from outside is replaced | The endpoint answers this app's pages only |
| `node`, `wrangler`, `celld`: secrets set while notes-export is disabled: it answers 503, and signs once enabled | A disabled fragment stays disabled |
| `node`: after an upgrade to 0.2.0, new secrets reload 0.2.0 | Secrets reload the version swapped in |
| `platform.secrets.of("org.statewalker.notes").put("EXPORT_SIGNING_KEY", …)` is refused (`SecretsError`); `bindings("org.statewalker.notes")` is empty while notes-export's holds the key; the settings view has no secrets card for notes | A fragment cannot read or set another fragment's secret |

While a server half is loaded again it answers 503 for a moment: the host replaces it by removing it and adding it again (a dev server is started again), as an upgrade does.

**Secrets on the server hosts** (`node`, `wrangler`, `celld`; statewalker/statewalker-platform#103, #111). The vault stays in the page. launch.json says `secrets: true`, and the page sends a fragment's bindings to the app's server when they change in that tab (`POST /_launch/fragments/<id>/secrets` `{ bindings }`, `src/server-secrets.ts`): a value set or cleared, the vault unlocked, or locked (an empty set, for each fragment the tab gave secrets). At boot it sends them only when its vault is unlocked, so a tab that starts locked does not wipe what another tab sent (tabs that disagree: statewalker/statewalker-platform#105). The endpoint has the guards of the other `_launch` endpoints and never answers a value. The server keeps the bindings in memory only, and loads that one server half again with them, its data kept, a disabled one kept disabled, at the version it runs; a restart of the launch starts without them until a page sends them again. "Remove with data" drops them.

Every runtime writes the configuration it runs to disk (CellB on Node reads a project folder, wrangler a config file, and celld keeps each deployment's vars in its state database). So the secrets go there sealed, the way the vault keeps them at rest (`scripts/sealed-vars.mjs`): the launch holds a random AES-GCM key per fragment, in memory only; each secret becomes a var `sealed:v1:<iv>:<ciphertext>`, bound to the fragment and the name; and the server half runs from a generated project in a temporary folder (`notes-sealed-*`, removed when the launch stops) whose entry imports the fragment's code and opens the sealed vars with the key each forwarded request carries (`x-launch-key`, which the launch sets and never takes from outside, and which a Durable Object's `fetch` does not see). The fragment's code reads plain env bindings, as on any host. Once the launch stops its keys are gone, and what the runtimes kept cannot be opened. A secret is in an env once a request has reached that isolate: a Durable Object's constructor, or an alarm before any request, sees none. `LAUNCH_SECRET` keeps its name: a secret named like it, or like a var or binding of the fragment, is left out with a warning. Cloudflare secrets come with statewalker/statewalker-root#266.

`tests/l10n.e2e.test.ts` (seam 2) switches the interface language, in an `en-US` browser context:

| Test step | Feature |
| --- | --- |
| In English: the picker is labelled "Language", the menu bar's "Notes" menu holds "New note… Ctrl+Alt+N", the tab, the card title, "Add note", "Write a note", "Notes: 0", the status bar's "New note", the palette's "New note…" | Every label read through system.l10n in the interface language, the inline texts and the English bundle |
| Picking "Français": "Langue", the "Bloc-notes" menu with "Nouvelle note… Ctrl+Alt+N", the tab and the card retitled "Bloc-notes", "Ajouter la note", "Écrire une note", "Nouvelle note" in the status bar, "Nouvelle note…" and "Saisir une commande…" in the palette, the view's `lang` is `fr` | The language switched live: menus, a view, its tab, the palette and the bars follow (`LanguagePicker`, `l10n.setLocale`) |
| The count stays "Notes: 0" in French | A text the French bundle lacks falls back to the default language's (English) bundle |
| Ctrl+Alt+N raises the "Nouvelle note" dialog ("Ajouter"); adding raises "Note ajoutée" | Dialogs and notifications in the language |
| Back to English: every text is English again, the note added in French is still listed, and a flag set on `window` before the switches is still there | No reload |
| `l10n.locales()` is `["en", "fr"]`; `setLocale("de")`, a language no bundle has, shows every text in English | The default language as the last fallback |
| On a phone (390×844), French retitles the tab bar ("Barre d'onglets", "Bloc-notes") and "Plus" lists the "Bloc-notes" menu and, under "Ouvrir", "Surfaces" (no French text: its inline title) | Labels reach the phone's tab bar and More menu |
| On a tablet (820×1180), French names the zone strip ("Zone droite", "Droite (0)") and the drawer ("Aucune vue ici.", "Fermer le tiroir") | Labels reach the tablet's drawers |

`tests/device-modes.e2e.test.ts` (seam 2) opens the app at a phone's, a tablet's and a desktop's width, each in a fresh profile:

| Test step | Feature |
| --- | --- |
| At 1280×800, `data-mode="desktop"`: the menu bar, the activity bar, the notes view in a dock tab, no tab bar; the surfaces view opens in a group right of it, in the right zone | The desktop mode: one dockview whose groups are the zones; a view's preferred zone (`zone` in the `views` point) |
| At 820×1180, `data-mode="tablet"`: the surfaces view opens in the "Right zone" drawer, not the dock; the drawer closes and the strip's "Right zone" button opens it again; a touch drag (CDP touch events) of the Notes tab to the dock's right edge splits it into a second group | The tablet mode: side zones as drawers, the centre a dockview whose panels drag by touch |
| At 390×844, `data-mode="phone"`: the notes view alone, a "Views" tab bar with "Notes" selected, no menu bar or dock tabs; "More" lists the menu bar's Notes menu and the Surfaces view, which opens as the one panel; the Notes tab brings the notes view back | The phone mode: one panel, a bottom tab bar and a "More" menu |
| Closing the notes tab on a desktop saves `workbench/layouts/desktop` (only the surfaces view); after a reload the notes view stays closed; resized to a phone's width the notes view is there (the phone's default layout, nothing saved for phone or tablet); back to a desktop's width it is closed again | A layout changed in one mode is saved in system.profile, survives a reload and leaves the other modes' layouts alone; the mode follows the width live |
| For each pair (desktop then phone, desktop then tablet, phone then desktop, tablet then desktop): a layout saved in the first mode, another in the second, a reload at the second width: every mode's stored layout unchanged, the second mode's views shown, the first mode's back on resizing | A reload at one width never saves another mode's layout (the workbench starts in the width's mode) |
| On a desktop with only a docked surface in the dock, opening the notes view puts it in the centre, left of the surface, and saves it there | A new zone group always gets an explicit place; the docked surfaces' group is never read as a zone |
| Dragging the Notes tab (mouse) into the right zone's group saves it in the right zone, and a reload keeps it there | A panel dragged to another zone's group moves its view to that zone in the model |
| `kernel.disable("org.statewalker.notes")` (a baseline fragment: removing it is refused) drops the notes view from the saved desktop layout; after a reload notes stays disabled, and enabling it contributes its view without opening it | A saved layout drops the views of a fragment that leaves (disabled or removed: the workbench sees the same view leaving) |

`tests/lunora.e2e.test.ts` (seam 2, browser, node, wrangler and celld; statewalker/statewalker-root#532, a prototype beyond the spec) installs `lunora-todos` from the catalog through the consent screen, renders its todos with Lunora's client, follows a second tab live over a WebSocket through the fragment DO, runs a command generated from Lunora's OpenAPI document from the palette, answers 503 while disabled without waking a DO (a socket too, on the server hosts), and keeps its data over a removal unless removed with data. On the server hosts an upgrade from another site is refused (403), one to a fragment the host does not hold answers 404, and under `wrangler` and `celld` a Worker's own port refuses one without the launch's secret. `tests/ws-bridge.test.ts` checks the WebSocket upgrade paths. On `node`, a malformed `Host` does not take the server down, and a handshake `ws` refuses closes the DO's socket. On `wrangler` and `celld`, against a stub dev server:
- the upstream socket carries the launch's secret and the page's subprotocols, not this connection's headers;
- messages (text and binary) and closes go both ways;
- a refusal reaches the page as its status and body, and an upstream that cannot be reached as 502, with the server still serving;
- a malformed `Host` opens nothing upstream.

`tests/archive-choice.test.ts` checks which archive a boot installs again for a recorded fragment: the profile's after an upgrade or a rollback, else the catalog's, so an app update that ships a new version reaches the user.

`tests/tour.e2e.test.ts` runs the tour (`pnpm tour`, above) on a fresh `node` host and fails on any page error in its 22 states.

### Where each test runs

`pnpm test` (the `ci` job) runs the shell's tests against the static build (`launch.json` `none`, no server halves): `notes`, `chrome`, `application`, `device-modes`, `l10n`, `settings`, `surfaces`, `host`, `vault` and `fragments-manager`. The client half is the same bundle on every host, so these features do not depend on which one serves `/fragments/…`. It also runs those that start their own launch: `notes-export` (`browser`), `discovery` (`browser`, `node`, `wrangler`), `move` and `move-tasks` (two `node` hosts), `host-jobs` (`node`, and `browser` for the refusal) and `tour` (`node`). `pnpm test:runtimes` (one `runtime (<name>)` job per runtime) runs `fragments` and `tasks` on `browser`, `node`, `wrangler` and `celld`; `remove-data` on `node`, `wrangler` and `celld` (its `browser` twin is `notes-export`); `secrets` on `browser`, `node`, `wrangler` and `celld` (statewalker/statewalker-platform#103, #111); `lunora` on `browser`, `node`, `wrangler` and `celld` (statewalker/statewalker-platform#121); and `upgrade` on `browser` and `node`, with only its refusal on `wrangler` and `celld` (statewalker/statewalker-root#543), and `upgrade-tabs` on `browser` and `node` (statewalker/statewalker-platform#131); and `move-hosts` on `browser`, `wrangler` and `celld`, each with `node` hosts (statewalker/statewalker-platform#112).

## Acceptance (spec statewalker/statewalker-root#215)

Criterion 2 of the spec, item by item, with the tests that cover it (all pass on `main` in CI):

| Criterion 2 item | Tests | Runtimes |
| --- | --- | --- |
| Extensions across `notes` and `notes-export` | `notes-export.e2e` "brings its action, command, menu entry and view; removed, they go and notes stays" | browser |
| Live install, upgrade and removal of `notes-export` | `notes-export.e2e` (install, consent, removal, retry); `remove-data.e2e`; `upgrade.e2e`; across open tabs, `upgrade-tabs.e2e` | install and removal: browser, node, wrangler, celld; upgrade: browser, node, wrangler, celld (celld refuses the class renames and deletions it cannot apply, saying why: statewalker/statewalker-root#543) |
| Menus, palette, keybindings, dialogs and notifications | `chrome.e2e` (all eleven tests) | static build |
| Settings | `settings.e2e` | static build |
| English and French switched live | `l10n.e2e`, `settings.e2e` "shows the labels in the interface language, switched live" | static build |
| Branding in light and dark | `application.e2e` "the brand" | static build |
| All three device modes | `device-modes.e2e` | static build |
| `/fragments/{id}/` routing, 404/503 for unavailable fragments | `fragments.e2e` "answers 404 …", "answers 503 for a disabled fragment without waking its DO" | browser, node, wrangler, celld |
| `openapi.json`, `host.json` and the index | `discovery.e2e` | browser, node, wrangler |
| `url:` placement and Move to a second CellB Node host, data intact, old data kept | `move.e2e` "moves notes with its data, reads it through /fragments/, rolls back, moves and confirms"; every other host pair refused before any step, `move-hosts.e2e` | two node hosts; refusals: browser, wrangler, celld |
| `/peers/{self}/…` equivalence | `fragments.e2e` "… and /peers/<self>/ as /"; `discovery.e2e` (each endpoint under `/peers/<self>/`) | browser, node, wrangler, celld |

The vault (criterion 5) is `vault.e2e`; tasks and `host-jobs.node` (criterion 8) are `tasks.e2e`, `move-tasks.e2e` and `host-jobs.e2e`; Move rollback and DO class migrations once per tag (criterion 9) are `move.e2e` and `upgrade.e2e`.

Not covered yet, each filed:
- upgrades of a server half on `wrangler` and `celld`: statewalker/statewalker-root#543;
- fragment secrets across tabs: statewalker/statewalker-platform#105;
- the endpoints' relay on `node` and `wrangler` open to any loopback client: statewalker/statewalker-platform#114.

## Internals

### Layout

```
platform.json          the platform version and the shared modules' ranges
application.json       the application definition: brand, baseline fragments, default layout
src/boot.ts            the shell: kernel, core fragments, client API, app fragments (React-free)
src/main.tsx           renders the workbench, docks surfaces through system.a2ui, keeps the open views in the URL
src/url-layout.ts      the open views kept in the URL state, through system.host's urlState
src/fragment-servers.ts  the launch configuration `browser`: the router ServiceWorker and the shard pool, following the kernel
src/tab-signals.ts     signals between the app's open tabs (BroadcastChannel, one topic per kind of change): upgrades and rollbacks followed live
src/fragments-sw.ts    CellB's router, as the app's ServiceWorker, behind discovery and the endpoints' relay
src/endpoints.ts       the page's side of the endpoints: relayed requests answered from the bus
src/fragment-shard.ts  a shard worker of the pool (CellB, SQLite WASM)
fragments/notes/       the notes fragment: fragment.jsonc, fragment.client.jsonc, client/, wrangler.jsonc, server/
fragments/surfaces/    the surfaces demo: the NoteEditor catalog component and a view with a surface
fragments/notes-export/upgrades/<version>/  later versions of notes-export the catalog offers (#262)
scripts/app-root.mjs   the app the scripts build and launch: this folder, or `STATEWALKER_APP_ROOT` (apps/assistant runs them on its own)
scripts/build.mjs      the build (Vite library builds, Tailwind CLI)
scripts/serve.mjs      a plain static server (no server halves; the tests use static-server.mjs)
scripts/launch.mjs     the launch configurations: browser, node, wrangler, celld
scripts/relay.mjs      the endpoints' relay to the open pages on the server launches, dropping a page gone silent
scripts/ws-bridge.mjs  WebSocket upgrades bridged to a server half: the fragment host's (node) or its dev server's (wrangler, celld)
scripts/test-runtimes.mjs  the server-half tests on the runtimes named
tests/                 the seam-2 browser tests; tests/runtimes.ts picks the runtimes
```

### The build

`scripts/build.mjs` writes `dist/`:

- `index.html` with the import map, generated from `platform.json`'s `shared` list;
- `shared/<module>.js`: one ES module per shared module. React and react-dom are CommonJS, so each gets an entry re-exporting its exports by name; their `require()`s of one another become imports, since an ES module cannot `require` in a browser;
- `main.js` and `main.css`: the shell, with the kernel, system.commands and system.workbench bundled in, and the workbench's and system.a2ui's prebuilt CSS (system.a2ui itself is a shared module: fragments import `defineComponent` and the renderer from it);
- `archives/<id>@<version>/`: each later version a fragment's `upgrades/<version>/` holds: its archive with the root files that folder overrides, and its server half bundled from that folder's `wrangler.jsonc`; `archives/index.json` lists them under `upgrades`;
- `archives/<id>/`: each folder of `fragments/`, its root files copied and its client half bundled to `client/index.js`, with `client/index.css` compiled by the Tailwind CLI against system.workbench's `tokens.css`, without preflight, and its server half bundled for CellB in a browser to `server/bundle.js`; `archives/index.json` lists them. The archives are not under `fragments/`: `/fragments/{id}/…` is the fragments' server halves;
- `fragments-sw.js`, `fragment-shard.js` and `assets/`: CellB's router and shard worker (with SQLite WASM), for the launch configuration `browser`;
- `launch.json`: `{ "fragments": "none" }`; the launch scripts serve their own.

Every bundle (the shell, the shared modules, the fragments) leaves the shared modules external as bare specifiers, so the import map resolves each to its one file. The build refuses an installed shared module outside its range in `platform.json`: moving one is a platform version change, which fragments declare against in `engines.platform`.

### The shell

`boot()` creates the kernel with `platform.json`'s version and the core fragments (system.security gating the bus's callers other than the user, system.profile's store over localStorage as the kernel's profile and its vault, loaded before the kernel starts, the workbench's and system.settings'; the workbench wired to the command bus, to system.l10n (which starts in the browser's language) and to the application's default layout, and started in the device mode of the window's width, since the URL state edits the current mode's layout before React renders; system.host with platform.browser's `createBrowserHostServices()` as its defaults), installs the client API's bindings (the bus, the workbench's dialogs and notifications, system.host's services, system.settings' values, system.l10n's model) and the A2UI model (`installA2ui`; agents' surface events are denied until system.security supplies a policy), fetches each app fragment's `fragment.jsonc` and the aspect files it lists, installs and enables them, and activates the client aspect.

Which app fragments: the kernel's records live in the user's profile, kept in localStorage under `org.statewalker.apps.notes:` (system.profile's store). A fresh profile, one without the application's record (`applications/org.statewalker.apps.notes`), installs and enables `application.json`'s `baseline`, then writes that record; `window.platform.firstRun` says which run this is. A later run installs again the fragments the profile records (`fragments/<id>`, core fragments aside), enabling those recorded enabled, plus any baseline fragment the profile lacks. A recorded fragment the app no longer serves is skipped with a warning and its record dropped, so it cannot stop later boots; a baseline fragment that cannot be fetched stops the boot. The kernel's `removeData` (a removal with `{ withData: true }`) deletes the fragment's settings values; a plain removal keeps them. The kernel gets the baseline as `KernelOptions.baseline`, so removing a baseline fragment is refused while disabling it works, and stays disabled on the next run. system.appearance gets `application.json`'s `brand` as the application's brand; `main.tsx` applies it to the page (`applyAppearance`: tokens, `.dark` following `prefers-color-scheme` unless `appearance.setMode` overrides it, title, icon), and renders its `BrandMark` above the workbench beside system.l10n's `LanguagePicker`.

Which views show: the views the URL state names (`#?views=<id>,<id>`) win, opened and closed in the current device mode's layout, which the workbench then saves as any change; a URL naming none leaves the workbench showing the mode's saved layout (`workbench/layouts/<mode>` in the profile), else its default layout, `layout.open` (the host's `layouts`, before the `layouts` point's). `bindLayoutToUrl` (`src/url-layout.ts`) then keeps the two in step: opening or closing a view replaces the URL's history entry with the current mode's open views, and a navigation to another URL state opens and closes views to match. A named view nobody contributes is skipped. A core fragment's module reference resolves to its in-process module (system.workbench's commands; system.settings' view, whose React module loads with it, bound to the model); an app fragment's resolves to an export of the contributor's client folder (`archives/<id>/<client dir>/<module>`), imported on first use. Activating an app fragment's client aspect links its `index.css`, removed when the aspect deactivates. The shell follows `system:fragments:resolved` and activates the client aspect of every fragment that resolves after boot (enabled again, or installed later), since its extensions come back on resolve.

## License

MIT. See [LICENSE](../../LICENSE).
