# apps/assistant

## What it is

The assistant demo of the platform (spec statewalker/statewalker-root#215, user story 64), private. It starts as the agents tracer (statewalker/statewalker-root#269): agent sessions on a fake model, whose tools are only the commands fragments expose to agents, called under the user's Allow/Ask/Block policy, with approvals reaching the user from any view. It runs, with no account and no network, in each launch configuration: CellB in the browser, CellB on Node and `wrangler dev`.

In the browser, the kernel loads the core fragments `system.profile`, `system.commands` (its bus gated by system.security), `system.security` (attended: an Ask waits for the user's answer), `system.agents` (the sessions, on the fake model, the approvals, the fragments' agent plugins and views' descriptions on request), `system.fragments` (the Fragments view: the catalog's fragments installed with the user's consent, an agent's proposals, and system.agents turned off and on), `system.workbench`, `system.a2ui`, `system.appearance`, `system.host`, `system.l10n` and, where server halves run, `system.tasks`. It then installs and enables the app's two baseline fragments, both client-only:

- `todos` contributes a Todos view and three commands: `list-todos` (exposed to agents as a read), `add-todo` (exposed as a write) and `clear-todos` (not exposed: the view's Clear button calls it for the user; no agent can).
- `chat` contributes a Chat view (and its activity bar entry): one agent session's events, its tools and agent plugins, a message field, and the session's mode. With system.agents turned off it says so, and picks a session up when it is on again. It reaches system.agents through the client API's `agents`; the session lives in system.agents, so closing the view leaves the turn running and reopening it shows the same session.

The todos view also tells an agent what it shows, when the agent asks: an `agent-context` contribution whose reference reports its items. `call system.workbench/get-context` returns it, and nothing about the chat view, which describes nothing (statewalker/statewalker-root#271).

`planner` is not in the baseline: the catalog offers it in the Fragments view. It has only an agent aspect, one agent plugin (instructions, a `day-plan` skill and an `organizer` agent) on system.agents' `agent-plugins` point. Installed, its plugin joins every session (the chat lists it; `plugins` asks the fake model for them); removed, it leaves. An agent may propose it: `call system.fragments/propose-install {"id":"org.statewalker.planner"}` always asks the user first, even with every action allowed, then opens the consent screen with the agent's reason; only the user's Install installs it.

The default layout (`application.json`) opens the Todos and Chat views as tabs of the centre, the chat in front.

The fake model (system.agents' README, "The fake model") answers `call <tool> [<json>]` with that tool call, then reports its result; `tools` lists the tools it was offered. So typing `call org.statewalker.todos/add-todo {"text":"milk"}` in the chat runs `add-todo` as the agent, under the policy. The policy is system.security's, set from the console for now: `platform.security.setPolicy({ actions: { read: "allow", write: "ask" } })`. An unset policy asks.

When the policy asks, system.agents raises the approval as a dialog ("Allow org.statewalker.todos/add-todo?") and a notification ("An agent waits for your approval") over whatever view is showing. Allow or Deny in either one answers the approval and dismisses the other; dismissing one leaves the other, and dismissing both denies the call.

## How to run it

From the repository root, after `pnpm install`:

1. `pnpm --filter @statewalker/assistant.app... run build`: builds the app and the packages it uses into `apps/assistant/dist/`.
2. `pnpm --filter @statewalker/assistant.app start` serves `dist/` on http://127.0.0.1:4173/ (`PORT` or `--port` changes it). Use `start:browser` (what `start` runs), `start:node` or `start:wrangler` for the three launch configurations, which run the core fragments' server halves (system.tasks) in the page, on CellB on Node or on `wrangler dev`.
3. `pnpm --filter @statewalker/assistant.app test`: the browser tests, against `dist/` (build first), in each launch configuration (wrangler's are skipped when wrangler is not installed).

The build and the launch configurations are apps/notes' scripts run on this folder (`scripts/build.mjs` and `scripts/launch.mjs` set `STATEWALKER_APP_ROOT`, `../notes/scripts/app-root.mjs`). The shell's ServiceWorker, shard worker and server-half wiring are apps/notes' too (`src/fragments-sw.ts`, `src/fragment-shard.ts`, `src/main.tsx` import them). A template app is to hold them for every demo (statewalker/statewalker-platform#68). apps/notes' README says what each launch configuration does.

`window.platform` holds the kernel, the command bus, the workbench model, system.security (`security`: `setPolicy`, `approvals()`, `answer`) and system.agents (`agents`: `start()`, `sessions()`), for the console and the tests.

## What the tests show

`tests/agents.e2e.test.ts` (seam 2) opens the built app in Chromium, each test in a fresh profile, in each launch configuration (`browser`, `node`, `wrangler`):

| Test step | Feature |
| --- | --- |
| The chat lists `list-todos` and `add-todo` as tools, not `clear-todos`, though `clear-todos` is a command on the bus | A session's tools are the `agent`-exposed commands only (system.agents over system.commands' harness projection) |
| With read and write allowed, `call org.statewalker.todos/add-todo {"text":"milk"}`: the reply is the tool's result, the Todos view lists "milk" | The fake model calls an agent-exposed command through the bus, as the session, through system.security's gate |
| `call org.statewalker.todos/clear-todos`: the reply says it is not a tool, and the todos are untouched | An unexposed command is never offered, and a call to it never runs |
| With `add-todo` blocked, the call fails `forbidden`; allowed, it runs | The user's Block and Allow |
| With writes asked and the user in the Todos view, the agent's call raises the dialog (showing the input) and the notification there; nothing runs until Allow in the dialog; then the todo appears, the notification leaves, and the chat shows the call waited and the reply | Ask suspends the call; approvals reach the user from any view, as a dialog and a notification; the turn resumes once approved |
| With writes asked, the chat closed and the dialog dismissed (Escape), the notification is still there; its Deny refuses the call; the reopened chat shows the same session and the refusal | Dismissing one leaves the other; the session runs in system.agents, not in its view |

`tests/plugins.e2e.test.ts` (seam 2, statewalker/statewalker-root#271), in each launch configuration:

| Test step | Feature |
| --- | --- |
| Install the planner from the Fragments view (the consent screen lists its plugin): the chat lists `org.statewalker.planner/planner` and `plugins` answers it; remove it: the plugin leaves the running session | Agent plugins carried by fragments, coming and going with them |
| `call system.workbench/get-context` answers the todos view with its description and items, not the chat view; before it, no session event holds them | Workbench context only on request, only what views describe |
| With every action allowed, `propose-install` still raises the approval; Allow opens the consent screen ("Proposed by: an agent: …"), nothing installed until Install; then the reply is `{"outcome":"installed"}` | An agent's install proposal always asks, and goes through the consent screen |
| Declining that consent screen answers `declined` and installs nothing | The user alone installs |
| Turn system.agents off in the Fragments view: the chat says agents are off, the todos view and commands work; a reload keeps it off; turned on, the chat has a session again | The platform without AI |

system.agents' own tests (seam 1) cover the sessions, tools, modes, capabilities, approvals, plugins and view descriptions in detail.

## Internals

```
application.json      the application definition: brand, baseline fragments, default layout
platform.json         the platform version and the shared modules (apps/notes')
src/boot.ts           the shell: kernel, core fragments (with system.security and system.agents), client API
src/main.tsx          renders the workbench; starts the server halves where the launch configuration says
fragments/todos/      a todo list: list-todos (agent read), add-todo (agent write), clear-todos (not exposed)
fragments/chat/       the chat view of an agent session (the client API's agents)
fragments/planner/    an agent plugin only (agent aspect), offered by the catalog
scripts/              apps/notes' build and launch run on this folder
tests/                the seam-2 browser tests
```

`boot()` creates one slot bus for the kernel and system.security, system.security attended, system.commands with its gate, and system.agents with the bus, system.security, the slot bus and the workbench's dialogs and notifications (the workbench's `describe` is its `describeView`), activates the agent aspect after the client aspect (and both for every fragment resolving later), creates system.fragments' manager over the app's catalog (`archives/index.json`), its module opening the Fragments view for an agent's proposal, then installs the client API with `agents`. The rest is apps/notes' boot, trimmed: no settings, placement or language picker.

## License

MIT. See [LICENSE](../../LICENSE).
