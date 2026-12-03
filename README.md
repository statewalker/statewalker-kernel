# statewalker-platform

## What it is

The kernel of a StateWalker application and its React shell. `packages/` holds the headless packages that start an application from a manifest (`backbone.*`), hold the workspace and its files (`workspace.*`), declare host capabilities (`platform.*`), and keep the state of the dock, panels, file explorer, settings and web-app projects; nothing there renders UI or depends on React. `packages-react/` holds the React renderers of that state: the substrate, the dock shell, the shadcn primitives, and the render, settings and inline views. `fragments/` holds the platform's core fragments, so far `system.commands`, `system.workbench`, `system.security`, `system.agents`, `system.a2ui`, `system.appearance`, `system.host` and `system.profile`, and `apps/` the demo applications, so far `notes`, `assistant` and `sandbox`. All packages but `kernel.core`, `fragment-build.*` and the core fragments (private for now) are published to npm under `@statewalker/*`.

## The shape

```
packages/
  kernel.core                                                fragment manifests, lifecycle and extension registry (private for now)
  client.core                                                the client API fragments' client halves import (private for now)
  fragment-build.core  fragment-build.node                   fragment.config.ts generator, content-hashed archives (private for now)
  host-cloudflare.core                                       the Cloudflare host: a Worker per fragment, deployed through the API (private for now)
  workspace.core     workspace.browser                       Workspace, files, adapters
  platform.core      platform.browser                        host capabilities as commands
  render.core  shell.core  mime.core                         panel specs, dock, file viewers
  inline.core  settings.core                                 inline content, settings
packages-react/
  ui.view.react      ui.view.shadcn                          React substrate (mount, hooks), shadcn primitives
  shell.view.react   render.view.react                       the dock shell (dockview-react), json-render boundary
  settings.view.react  inline.view.react                     settings dialog, inline content
fragments/
  system.commands                                            the command bus, commands and keybindings points (private for now)
  system.security                                            capabilities, grants, the Allow/Ask/Block policy (private for now)
  system.agents                                              agent sessions, agent-exposed commands as tools, approvals from any view (private for now)
  system.workbench                                           the views and layouts points, the workbench model, its zones and device modes (private for now)
  system.profile                                             the user's profile on the device: layouts, kernel records, the secrets vault (private for now)
packages-attic/
  backbone.*  explorer.core  platform.node  webapp.*  workspace-vcs.core   published, not used by the platform
apps/
  notes                                                      the notes demo: the shell tracer, in the browser (private)
  assistant                                                  the assistant demo: agents on a fake model, tools, policy, approvals, ask-user and server-half surfaces (private)
  sandbox                                                    untrusted code in a random-origin iframe behind a broker (private)
scripts/                                                     maintenance scripts (see Reference)
tests/                                                       repository-level tests (no-React rule, release coverage)
```

The suffix says where a package runs: `.core` runs anywhere (no DOM, no Node built-ins), `.browser` needs a browser, `.node` needs Node.

Main runtime dependencies between the packages (arrows point at the dependency; some edges omitted):

```
backbone.browser ─┐
backbone.node ────┴─> backbone.core                      (no other dependencies)

kernel.core                                              (shared-slots only)
system.commands ─> kernel.core                           (and shared-commands)
system.security ─> system.commands, kernel.core          (and webrun-biscuit, shared-slots)
system.agents ─> system.security, system.commands, kernel.core  (and shared-slots)
system.workbench ─> kernel.core                          (client half: dockview-react, React)
system.profile ─> kernel.core, ui.view.shadcn (client)
client.core                                              (no dependencies)
apps/notes ─> system.workbench, system.commands, system.profile, client.core, ui.view.shadcn
apps/assistant ─> system.agents, system.security, and apps/notes' dependencies (its scripts are apps/notes')
fragment-build.node ─> fragment-build.core ─> kernel.core  (zod, peer; tsx for the config)

platform.browser ─┐
platform.node ────┴─> platform.core ─────────────┐
workspace.browser ───────────────────────────────┤
workspace-vcs.core ──────────────────────────────┤
settings.core ───────────────────────────────────┤
explorer.core ─> mime.core ─> shell.core ─> render.core ─> workspace.core
webapp.browser ─> webapp.core ───────────────────┘
inline.core                                              (shared-* only)
```

The React packages, on top of those:

```
shell.view.react ──┬─> render.view.react                (@json-render/react)
                   ├─> render.core, shell.core
settings.view.react┼─> settings.core, shell.core
inline.view.react ─┼─> inline.core, mime.core
                   └─> ui.view.react ─> ui.view.shadcn  (Radix, Tailwind v4 classes)
                            └─> workspace.core, workspace.browser
```

| Package | What it does | npm |
| --- | --- | --- |
| [kernel.core](packages/kernel.core) | The platform kernel: validates `fragment.jsonc` against its versioned JSON Schema, refuses what this host cannot run, and keeps the fragment lifecycle (installed, enabled, resolved, active per aspect) as membership in the `system:fragments:*` keyed slots, and routes extensions (static and runtime, dormant until their owner arrives, validated against the point's schema, with lazy references) to the extension points' owners. | not published yet |
| [system.commands](fragments/system.commands) | The first core fragment: declares the `commands` and `keybindings` points; calls commands declared as OpenAPI operations on the bus (input and output checked against their schemas, typed errors), and projects the opt-in `agent` and `mcp` exposures to harness tool documents and MCP tools. | not published yet |
| [system.workbench](fragments/system.workbench) | The core fragment owning the workbench: declares the `views` and `layouts` points, keeps which views exist and where the open ones are (left, right, bottom and centre zones, a layout per device mode saved in the profile; a view closes, and leaves saved layouts, when its fragment leaves), and renders them by the window's width: a dockview on a desktop, drawers on a tablet, one panel with a bottom tab bar on a phone, with the shadcn tokens; prebuilt CSS without preflight, and the tokens for fragments' CSS. | not published yet |
| [system.profile](fragments/system.profile) | The core fragment keeping the user's profile on the device: a key-value store of JSON values over Web Storage or memory (a `KernelProfile`), holding the workbench's layouts per device mode, and the encrypted secrets vault with its view. | not published yet |
| [client.core](packages/client.core) | The client API a fragment's client half imports by bare specifier (shared through the shell's import map): the command bus, installed by the shell at boot. | not published yet |
| [fragment-build.core](packages/fragment-build.core), [fragment-build.node](packages/fragment-build.node) | Fragment authoring: `defineFragment` for `fragment.config.ts`, generating `fragment.jsonc`, the aspect files, a standard `wrangler.jsonc` and the `openapi.json` command catalogue (commands' schemas from Zod, the operations `system.commands` calls); packs the built folder into a content-hashed archive the kernel installs with no build; the `fragment-build` command. | not published yet |
| [system.security](fragments/system.security) | The core fragment that issues capabilities: declares the `capabilities` point (standing grants, system code only), issues Biscuit capabilities to agents, peers and sandboxes, and gates their command calls on the bus by deny-by-default grants and the user's Allow/Ask/Block policy, Ask suspending the call until the user answers. The user's own calls are not restricted. | not published yet |
| [system.agents](fragments/system.agents) | The core fragment running agent sessions: their tools are the `agent`-exposed commands (harness tools), each call made with a capability system.security issues to the session, under the user's Allow/Ask/Block policy; session events, modes (`default`, `read-only`), a fake model by default, and every approval raised as the workbench's dialog and notification from any view. The one core fragment that can be disabled. | not published yet |
| [host-cloudflare.core](packages/host-cloudflare.core) | The Cloudflare host: each fragment's server half is one Worker named after its id, installed, upgraded (new Durable Object migrations only), disabled and removed through the Cloudflare API with an account token read from the vault; declared fragment secrets become the Worker's Cloudflare secrets. | not published yet |
| [backbone.core](packages-attic/backbone.core) | `AppManifest`, module resolution and the fragment activation loop. No dependencies. | [@statewalker/backbone.core](https://www.npmjs.com/package/@statewalker/backbone.core) |
| [backbone.browser](packages-attic/backbone.browser) | Browser bootstrap: bundler mode or runtime import maps with es-module-shims. | [@statewalker/backbone.browser](https://www.npmjs.com/package/@statewalker/backbone.browser) |
| [backbone.node](packages-attic/backbone.node) | Node bootstrap and the `backbone-start` / `backbone-watch` scripts. | [@statewalker/backbone.node](https://www.npmjs.com/package/@statewalker/backbone.node) |
| [workspace.core](packages/workspace.core) | The `Workspace`: files, projects, adapters, logging. | [@statewalker/workspace.core](https://www.npmjs.com/package/@statewalker/workspace.core) |
| [workspace.browser](packages/workspace.browser) | Opens a browser directory as the workspace and keeps it across reloads. | [@statewalker/workspace.browser](https://www.npmjs.com/package/@statewalker/workspace.browser) |
| [workspace-vcs.core](packages-attic/workspace-vcs.core) | Git for a workspace project: init, add, commit, log, status, HTTP remotes. | [@statewalker/workspace-vcs.core](https://www.npmjs.com/package/@statewalker/workspace-vcs.core) |
| [platform.core](packages/platform.core) | Host capabilities (pickers, downloads, clipboard, preferences, URL state) as command declarations. | [@statewalker/platform.core](https://www.npmjs.com/package/@statewalker/platform.core) |
| [platform.browser](packages/platform.browser) | Browser handlers for the platform commands. | [@statewalker/platform.browser](https://www.npmjs.com/package/@statewalker/platform.browser) |
| [platform.node](packages-attic/platform.node) | Node handlers for the preference commands. | [@statewalker/platform.node](https://www.npmjs.com/package/@statewalker/platform.node) |
| [render.core](packages/render.core) | Panel spec store, saved dock layout, renderer catalogs. | [@statewalker/render.core](https://www.npmjs.com/package/@statewalker/render.core) |
| [shell.core](packages/shell.core) | Dock state and the show/close/focus panel commands. | [@statewalker/shell.core](https://www.npmjs.com/package/@statewalker/shell.core) |
| [mime.core](packages/mime.core) | Chooses a viewer for a file by MIME type; `files:open` / `files:visualize`. | [@statewalker/mime.core](https://www.npmjs.com/package/@statewalker/mime.core) |
| [explorer.core](packages-attic/explorer.core) | File explorer state: navigation, tree, search, file commands. | [@statewalker/explorer.core](https://www.npmjs.com/package/@statewalker/explorer.core) |
| [inline.core](packages/inline.core) | Types and slot for components embedded in content. | [@statewalker/inline.core](https://www.npmjs.com/package/@statewalker/inline.core) |
| [settings.core](packages/settings.core) | Settings sections and their state. | [@statewalker/settings.core](https://www.npmjs.com/package/@statewalker/settings.core) |
| [webapp.core](packages-attic/webapp.core) | Web-app projects: convention detection, config, module-server cache. | [@statewalker/webapp.core](https://www.npmjs.com/package/@statewalker/webapp.core) |
| [webapp.browser](packages-attic/webapp.browser) | Serves a web-app project from a ServiceWorker with cross-origin isolation headers. | [@statewalker/webapp.browser](https://www.npmjs.com/package/@statewalker/webapp.browser) |
| [ui.view.react](packages-react/ui.view.react) | React substrate: `mount`, `AppRoot`, the `core:views` slot, slot and adapter hooks, theme binding. | [@statewalker/ui.view.react](https://www.npmjs.com/package/@statewalker/ui.view.react) |
| [ui.view.shadcn](packages-react/ui.view.shadcn) | shadcn primitives (Radix) and the `cn()` helper. | [@statewalker/ui.view.shadcn](https://www.npmjs.com/package/@statewalker/ui.view.shadcn) |
| [shell.view.react](packages-react/shell.view.react) | The dock: dockview-react host, `MainShell`, `ShellHeader`, `JsonPanel`. | [@statewalker/shell.view.react](https://www.npmjs.com/package/@statewalker/shell.view.react) |
| [render.view.react](packages-react/render.view.react) | The only `@json-render/react` boundary: `<SpecRenderer spec registry>`. | [@statewalker/render.view.react](https://www.npmjs.com/package/@statewalker/render.view.react) |
| [settings.view.react](packages-react/settings.view.react) | Settings dialog and header button. | [@statewalker/settings.view.react](https://www.npmjs.com/package/@statewalker/settings.view.react) |
| [inline.view.react](packages-react/inline.view.react) | Renders components embedded in content. | [@statewalker/inline.view.react](https://www.npmjs.com/package/@statewalker/inline.view.react) |

`packages-attic/` holds published packages the platform itself does not use: `backbone.*`, `explorer.core`, `platform.node`, `webapp.*` and `workspace-vcs.core`. They keep their names and versions and are still built, tested and released, because other projects may install them from npm; nothing in the core folders may depend on them. A package leaves the attic in one of two ways: it moves to the project that uses it, or the maintainers deprecate it on npm and delete its code.

Every package is public except `kernel.core`, `client.core`, `host-cloudflare.core`, `fragment-build.*`, `system.commands`, `system.workbench`, `system.security` and `system.agents`, which stay private until their names are confirmed and their first versions published. The apps are private: [apps/notes](apps/notes) boots the platform in the browser and carries the browser tests (seam 2, Playwright); [apps/assistant](apps/assistant) shows agent sessions on a fake model, their tools and approvals; [apps/sandbox](apps/sandbox) runs untrusted code in a random-origin iframe behind a broker with visible grants.

This repository is becoming the platform (statewalker-platform, specified in statewalker/statewalker-root#215), so it takes the platform's layout. `packages/` holds only UI-free, isomorphic packages: `lint:check` fails on any `react` or `react-dom` import there (a Biome rule) and on React entering without an import (`scripts/check-no-react.mjs`: `.tsx`/`.jsx` files, a tsconfig `jsx` option, React in a `package.json`); `tests/no-react-in-packages.test.ts` checks both. A core fragment's `src/` is React-free the same way (React imports and `.tsx`/`.jsx` files fail there), while its `client/` folder, the client aspect's default folder, may use React. React code goes to `packages-react/` or a fragment's `client/`, the core fragments to `fragments/` and the demos to `apps/`. The six React packages came from statewalker-shell-react (statewalker/statewalker-root#245) with their names and versions; the views of integration fragments (explorer, MIME viewers, workspace, web app, AI configuration) stay there for now.

Dependencies from outside the repository, by package: `@statewalker/shared-adapters`, `shared-baseclass`, `shared-commands`, `shared-logger`, `shared-logger-pino`, `shared-registry`, `shared-slots`; `@statewalker/webrun-files` and its `-browser`, `-node`, `-mem`, `-composite` backends, `webrun-builder`, `webrun-modules`; `@statewalker/webrun-site-builder`, `webrun-site-host`; `@statewalker/vcs-*` (used by `workspace-vcs.core`); `semver`, `jsonc-parser` and `@cfworker/json-schema` (used by `kernel.core`; the last also by `system.commands`); `vite`, `tailwindcss` with `@tailwindcss/cli`, and `playwright` (the build and browser tests of `apps/notes`; the CLI also builds `system.workbench`'s CSS); `@statewalker/webrun-biscuit` (used by `system.security`).

## How to run it

Requirements: Node 24 and pnpm 10 through corepack (the version is pinned in `packageManager`).

1. `corepack enable`
2. `pnpm install`
3. `pnpm run build` — builds every package's `dist/` with tsdown, dependencies first.
4. `pnpm run test` — vitest in every package.
5. `pnpm run typecheck` — `tsc --noEmit` in every package. Needs step 3 (see below).
6. `pnpm run lint:check` and `pnpm run format:check` — Biome, as CI runs them. `pnpm run lint` and `pnpm run format` apply the fixes.

To work on one package: `pnpm --filter @statewalker/platform.browser test` (or `build`, `typecheck`, `test:watch` where the package defines it).

## Why it is the way it is

### No UI code in the kernel

State and behaviour live in `packages/`; React views live in the `*.view.react` packages of `packages-react/`, which depend on them. Because of that split, every package is tested with vitest in Node (`packages/`) or jsdom (`packages-react/`), without a browser.

### Packages publish built code and their sources

Each package's `exports` point at `dist/` (JavaScript plus `.d.ts`, built by tsdown without bundling), and also carry a `source` condition that points at `src/*.ts`. `src/` is in `files`, so the sources ship to npm too. Consumers get plain JavaScript; tools that resolve the `source` condition, such as the vitest configs here, run against TypeScript without a build.

### The backbone depends on nothing else

`backbone.*` packages may depend at runtime only on each other. `backbone.core` vendors the small logger it needs instead of depending on `@statewalker/shared-logger`. `scripts/check-backbone-isolation.ts` checks the rule; CI does not run it.

### Fragments talk through commands and slots, not imports

Most `.core` packages export a `./fragment` entry (an `init(ctx)` for the backbone) and communicate through the workspace's `Commands` bus (`@statewalker/shared-commands`) and slots (`@statewalker/shared-slots`). A fragment can be replaced, or run without its UI, as long as someone answers the same commands.

## What will surprise you

- **`pnpm run typecheck` fails on a fresh clone** with `TS2307: Cannot find module '@statewalker/workspace.core' or its corresponding type declarations`. `tsc` reads sibling packages' types from their `dist/`, which only exists after `pnpm run build`. Tests do not have this problem, because vitest resolves the `source` condition.
- **A command that never returns.** Every command declared here uses the `silent` dispatch policy: if no fragment handles the command when it is called, the promise never settles and nothing is logged. Check that the fragment that handles it is in the manifest and starts first.
- **Fragments missing at runtime after installing from npm.** The backbone follows only `workspace:` dependencies to find fragments. In an installed (non-workspace) project, list every fragment in the manifest's `roots`.
- **`pnpm run lint:check` prints warnings.** Accessibility rules are set to `warn` in `biome.json`; warnings do not fail the check.
- **The `./styles` entries of the React packages are CSS only.** They have no types by design; `.attw.json` tells attw (CI's `package-checks`) to skip them. Tailwind v4 in the consuming app picks up the classes through each `styles.css`'s `@source` globs.
- `turbo.json` exists, but the root scripts use `pnpm -r`, which already runs packages in dependency order.

## Reference

### Commands

| Command | Does |
| --- | --- |
| `pnpm run build` | `pnpm -r run build` (tsdown) |
| `pnpm run test` | `pnpm -r run test` (vitest) |
| `pnpm run typecheck` | `pnpm -r run typecheck` (`tsc --noEmit`) |
| `pnpm run lint` / `lint:check` | `biome check --write .` / `biome check .` |
| `pnpm run format` / `format:check` | `biome format --write .` / `biome format .` |
| `pnpm changeset` | Record a version bump and changelog entry for your change. |
| `pnpm exec tsx scripts/check-backbone-isolation.ts` | Check that `backbone.*` declares no runtime `@statewalker/*` dependency other than `backbone.*`. |

`scripts/scaffold-substrate.sh` creates empty package skeletons and is not needed for normal work.

### Conventions

- Workspace packages refer to each other with `workspace:^`. External versions come from the catalog in `pnpm-workspace.yaml` (`catalog:`).
- Biome 2 formats and lints everything (2 spaces, double quotes, 100 columns).

### Releases

Merging the version pull request publishes (`.github/workflows/ci.yml`, jobs `version`, `pack` and `publish`). `pack` walks `packages/`, `packages-react/`, `packages-attic/` and `fragments/`; `tests/release-coverage.test.ts` fails when a public package sits where neither the workspace globs nor that loop reach. After CI passes on `main`, the `version` job adds changesets for packages whose packed contents differ from npm's `latest` and opens or updates a "chore: version packages" pull request that applies all pending changesets; merging it packs what npm lacks, and `publish` uploads it with npm trusted publishing and provenance and tags a GitHub release per package. To choose the bump or the changelog text yourself, add a changeset with `pnpm changeset` in your pull request.

One-time set-up: npm's trusted publisher for each package names this repository, `ci.yml` and the `npm` environment (only `main`, no required reviewers); the `statewalker-release` GitHub App opens the version pull request, so its checks run. A package npm has never seen fails `publish` with a 404 until its first version is published by hand.

### License

MIT, see [LICENSE](LICENSE).
