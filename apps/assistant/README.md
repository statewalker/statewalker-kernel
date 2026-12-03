# apps/assistant

## What it is

The assistant demo of the platform (spec statewalker/statewalker-root#215, user story 64), private. It starts as the agents tracer (statewalker/statewalker-root#269): agent sessions on a fake model, whose tools are only the commands fragments expose to agents, called under the user's Allow/Ask/Block policy, with approvals reaching the user from any view. It runs, with no account and no network, in each launch configuration: CellB in the browser, CellB on Node and `wrangler dev`.

In the browser, the kernel loads the core fragments `system.profile`, `system.commands` (its bus gated by system.security), `system.security` (attended: an Ask waits for the user's answer), `system.agents` (the sessions, on the fake model, and the approvals), `system.workbench`, `system.a2ui`, `system.appearance`, `system.host`, `system.l10n` and, where server halves run, `system.tasks`. It then installs and enables the app's two baseline fragments, both client-only:

- `todos` contributes a Todos view and three commands: `list-todos` (exposed to agents as a read), `add-todo` (exposed as a write) and `clear-todos` (not exposed: the view's Clear button calls it for the user; no agent can).
- `chat` contributes a Chat view (and its activity bar entry): one agent session's events, a message field, and the session's mode. It reaches system.agents through the client API's `agents`; the session lives in system.agents, so closing the view leaves the turn running and reopening it shows the same session.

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

system.agents' own tests (seam 1) cover the sessions, tools, modes, capabilities and approvals in detail.

## Internals

```
application.json      the application definition: brand, baseline fragments, default layout
platform.json         the platform version and the shared modules (apps/notes')
src/boot.ts           the shell: kernel, core fragments (with system.security and system.agents), client API
src/main.tsx          renders the workbench; starts the server halves where the launch configuration says
fragments/todos/      a todo list: list-todos (agent read), add-todo (agent write), clear-todos (not exposed)
fragments/chat/       the chat view of an agent session (the client API's agents)
scripts/              apps/notes' build and launch run on this folder
tests/                the seam-2 browser tests
```

`boot()` creates one slot bus for the kernel and system.security, system.security attended, system.commands with its gate, and system.agents with the bus, system.security, the slot bus and the workbench's dialogs and notifications, then installs the client API with `agents`. The rest is apps/notes' boot, trimmed: no settings, fragment manager, placement or language picker.

## License

MIT. See [LICENSE](../../LICENSE).
