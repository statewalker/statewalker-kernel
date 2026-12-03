# apps/assistant

## What it is

The assistant demo of the platform (spec statewalker/statewalker-root#215, user story 64), private. It starts as the agents tracer (statewalker/statewalker-root#269): agent sessions on a fake model, whose tools are only the commands fragments expose to agents, called under the user's Allow/Ask/Block policy, with approvals reaching the user from any view. Agents ask the user through A2UI surfaces, and a fragment's server half places its own surface (statewalker/statewalker-root#270). It runs, with no account and no network, in each launch configuration: CellB in the browser, CellB on Node and `wrangler dev`.

In the browser, the kernel loads the core fragments `system.profile`, `system.commands` (its bus gated by system.security), `system.security` (attended: an Ask waits for the user's answer), `system.agents` (the sessions, on the fake model, the approvals, the fragments' agent plugins and views' descriptions on request), `system.fragments` (the Fragments view: the catalog's fragments installed with the user's consent, an agent's proposals, and system.agents turned off and on), `system.workbench`, `system.a2ui`, `system.appearance`, `system.host`, `system.l10n`, `system.settings` (where the user enters fragments' secrets) and, where server halves run, `system.tasks`. It then installs and enables the app's four baseline fragments:

- `todos` contributes a Todos view and three commands: `list-todos` (exposed to agents as a read), `add-todo` (exposed as a write) and `clear-todos` (not exposed: the view's Clear button calls it for the user; no agent can).
- `model-proxy` is the model proxy (statewalker/statewalker-root#272). Its client half declares two secrets on system.profile's `secrets` point, `MODEL_API_KEY` ("Model provider key") and `MODEL_ENDPOINT` ("Model provider endpoint"); its server half gets them from the vault as env bindings and calls the provider with the key. See "The provider key" below.
- `tally` has a server half: its fragment DO keeps a tally and sends its own A2UI surface (the count, "+1" and "Reset"). Its client half's Tally view (and activity bar entry) places that surface in system.a2ui as a server half's surface, and posts each of its events (the buttons' actions, which reach the surface's sender) to the DO, applying the update it answers (`GET /surface`, `POST /events`, `GET /state`; `fragments/tally/server/index.js`).
- `chat` contributes a Chat view (and its activity bar entry): one agent session's events, its tools and agent plugins, a message field, and the session's mode. With system.agents turned off it says so, and picks a session up when it is on again. It reaches system.agents through the client API's `agents`; the session lives in system.agents, so closing the view leaves the turn running and reopening it shows the same session.

The todos view also tells an agent what it shows, when the agent asks: an `agent-context` contribution whose reference reports its items. `call system.workbench/get-context` returns it, and nothing about the chat view, which describes nothing (statewalker/statewalker-root#271).

`planner` is not in the baseline: the catalog offers it in the Fragments view. It has only an agent aspect, one agent plugin (instructions, a `day-plan` skill and an `organizer` agent) on system.agents' `agent-plugins` point. Installed, its plugin joins every session (the chat lists it; `plugins` asks the fake model for them); removed, it leaves. An agent may propose it: `call system.fragments/propose-install {"id":"org.statewalker.planner"}` always asks the user first, even with every action allowed, then opens the consent screen with the agent's reason; only the user's Install installs it.

The default layout (`application.json`) opens the Todos and Chat views as tabs of the centre, the chat in front.

The fake model (system.agents' README, "The fake model") answers `call <tool> [<json>]` with that tool call, then reports its result; `tools` lists the tools it was offered. So typing `call org.statewalker.todos/add-todo {"text":"milk"}` in the chat runs `add-todo` as the agent, under the policy. The policy is system.security's, set from the console for now: `platform.security.setPolicy({ actions: { read: "allow", write: "ask" } })`. An unset policy asks.

An agent asks the user with `system.agents/ask-user` (system.agents' README, "Asking the user"): `call system.agents/ask-user {"title":"Your name","question":"What is your name?"}` places a generated form, and `fields` or an A2UI `surface` of the agent's own give it more. The question shows over whatever view is showing, at the bottom right (`src/questions.tsx`), with "Pop out" (into the dock) and Dismiss; Submit returns the answer to the turn. A surface with an unknown component or raw HTML is refused and never shown.

### The provider key

Sessions run on the fake model until the user stores a provider's key and endpoint: create the vault (the Vault view), then enter both in the Settings view, under "Model proxy". From then on, each model step goes to the model proxy, `POST /fragments/org.statewalker.model-proxy/next { messages, tools }`, with no credential; the proxy posts the same to the endpoint with `Authorization: Bearer <key>` and answers the step. The session chooses at each step by whether both secrets are set (never reading a value), so clearing one goes back to the fake model.

The key stays on the proxy's side. The page holds it only inside the vault, the host gives it to model-proxy's server half alone, and nothing the agent reaches carries it: not the session's events, its tools, tool inputs or outputs, or the messages. The proxy forwards only `{ messages, tools }` (no header or field of the caller's, so the endpoint cannot be changed from the page), never follows a redirect (`redirect: "manual"`; a 3xx is a failure), reports a provider's failure by its status alone, and cuts the key out of the step it answers, so a provider that echoes it gives the agent `[redacted]`.

The provider speaks the session's own step format (`{ messages, tools }` in, `{ text?, toolCalls? }` out), as the tests' fake provider does; an adapter to a real provider's API is not built yet. The proxy runs with the key only in the launch configuration `browser`, where the host gives server halves their secrets from the vault; under `node` and `wrangler` every session stays on the fake model.

### Approvals

When the policy asks, system.agents raises the approval as a dialog ("Allow org.statewalker.todos/add-todo?") and a notification ("An agent waits for your approval") over whatever view is showing. Allow or Deny in either one answers the approval and dismisses the other; dismissing one leaves the other, and dismissing both denies the call.

## How to run it

From the repository root, after `pnpm install`:

1. `pnpm --filter @statewalker/assistant.app... run build`: builds the app and the packages it uses into `apps/assistant/dist/`.
2. `pnpm --filter @statewalker/assistant.app start` serves `dist/` on http://127.0.0.1:4173/ (`PORT` or `--port` changes it). Use `start:browser` (what `start` runs), `start:node` or `start:wrangler` for the three launch configurations, which run the core fragments' server halves (system.tasks) in the page, on CellB on Node or on `wrangler dev`.
3. `pnpm --filter @statewalker/assistant.app test`: the browser tests, against `dist/` (build first), in each launch configuration (wrangler's are skipped when wrangler is not installed).

The build and the launch configurations are apps/notes' scripts run on this folder (`scripts/build.mjs` and `scripts/launch.mjs` set `STATEWALKER_APP_ROOT`, `../notes/scripts/app-root.mjs`). The shell's ServiceWorker, shard worker and server-half wiring are apps/notes' too (`src/fragments-sw.ts`, `src/fragment-shard.ts`, `src/main.tsx` import them). A template app is to hold them for every demo (statewalker/statewalker-platform#68). apps/notes' README says what each launch configuration does.

`window.platform` holds the kernel, the command bus, the workbench model, the vault and fragments' secrets (`vault`, `secrets`), system.settings (`settings`), system.security (`security`: `setPolicy`, `approvals()`, `answer`) and system.agents (`agents`: `start()`, `sessions()`), for the console and the tests.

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

`tests/surfaces.e2e.test.ts` (seam 2, statewalker/statewalker-root#270), in the same launch configurations:

| Test step | Feature |
| --- | --- |
| With the user in the Todos view, the fake model's `ask-user` shows the question there; the user types the answer and submits; the chat shows the question and the answer as the tool's result | `ask-user` shows a generated form from any view; the answer returns to the turn |
| The user pops the question out; it shows in the dock, is answered there, and leaves the dock | Agents' surfaces pop out into the dock |
| An `ask-user` surface with an `Html` component, or with `dangerouslySetInnerHTML`, is refused: no question, no surface | Agents' surfaces render known components only |
| The Tally view shows the server half's surface (origin `server`); Reset, +1, +1 show 0, 1, 2, and the server half's state lists the three events | A server half's surface renders, and its events reach the server half |

Headless (`ask-user` answering "unavailable" when no view follows the questions) is covered by system.agents' `ask-user.test.ts` (seam 1).

`tests/plugins.e2e.test.ts` (seam 2, statewalker/statewalker-root#271), in each launch configuration:

| Test step | Feature |
| --- | --- |
| Install the planner from the Fragments view (the consent screen lists its plugin): the chat lists `org.statewalker.planner/planner` and `plugins` answers it; remove it: the plugin leaves the running session | Agent plugins carried by fragments, coming and going with them |
| `call system.workbench/get-context` answers the todos view with its description and items, not the chat view; before it, no session event holds them | Workbench context only on request, only what views describe |
| With every action allowed, `propose-install` still raises the approval; Allow opens the consent screen ("Proposed by: an agent: …"), nothing installed until Install; then the reply is `{"outcome":"installed"}` | An agent's install proposal always asks, and goes through the consent screen |
| Declining that consent screen answers `declined` and installs nothing | The user alone installs |
| Turn system.agents off in the Fragments view: the chat says agents are off, the todos view and commands work; a reload keeps it off; turned on, the chat has a session again | The platform without AI |

`tests/vault-key.e2e.test.ts` (seam 2, launch configuration `browser`), against a fake provider, an HTTP server in the test that records what it receives:

| Test step | Feature |
| --- | --- |
| Without a key, `hello` gets the fake model's answer and the provider is not called | The fake model by default, no account, no network |
| The user creates the vault and enters the endpoint and key in Settings; a turn with a tool call reaches the provider twice, each time with `Authorization: Bearer <key>`, and the tool runs | The proxy calls the provider with the vault's key (statewalker/statewalker-root#272) |
| A provider that echoes the key: the reply shows `[redacted]` | The proxy cuts the key out of what it answers |
| The key is in none of the session's events (tool inputs and outputs), its tools, `system.workbench/get-context`'s answer (the agent calls it), the chat, the messages the provider got, or the page's requests to the proxy and their answers | Agents never see the key |

`tests/model-proxy.test.ts` (seam 1) covers the proxy alone: what it forwards, redaction, no redirect, the refusals and the provider's failures.

system.agents' own tests (seam 1) cover the proxy model, the sessions, tools, modes, capabilities, approvals, plugins and view descriptions in detail.

## Acceptance (spec statewalker/statewalker-root#215)

Criterion 3 of the spec, item by item, with the tests that cover it (all pass on `main` in CI, in the `ci` job):

| Criterion 3 item | Tests | Runtimes |
| --- | --- | --- |
| Tools only for `agent`-exposed commands | `agents.e2e` "offers only the agent-exposed commands as tools", "the fake model calls an agent-exposed command; an unexposed one is refused unrun" | browser, node, wrangler |
| Allow, Ask and Block | `agents.e2e` "Allow runs the call; Block refuses it", "Ask shows the approval in another view; approving resumes the turn" | browser, node, wrangler |
| Approvals and `ask-user` surfaces from any view, popping out to a dock | `agents.e2e` "Ask answered from the notification, …"; `surfaces.e2e` "the fake model's ask-user shows a form over another view; …", "the user pops the question out into the dock and answers it there" | browser, node, wrangler |
| A server half's A2UI surface | `surfaces.e2e` "a server half's surface renders, and its events reach the server half" | browser, node, wrangler |
| Unknown components and raw HTML refused | `surfaces.e2e` "an agent surface with an unknown component or raw HTML is refused, never shown" | browser, node, wrangler |
| A vault-held key used only by the proxy, never visible to the agent | `vault-key.e2e` "the proxy calls the provider with the stored key; the agent never sees it"; `model-proxy.test` (seam 1) | browser |

Also shown, beyond criterion 3: agent plugins carried by fragments, workbench context on request, install proposals and the platform with system.agents off (`plugins.e2e`, statewalker/statewalker-root#271).

Not covered yet, each filed: the vault-held key under `node` and `wrangler`, whose hosts give server halves no secrets yet (statewalker/statewalker-platform#103, statewalker/statewalker-platform#111); every session there stays on the fake model.

## Internals

```
application.json      the application definition: brand, baseline fragments, default layout
platform.json         the platform version and the shared modules (apps/notes')
src/boot.ts           the shell: kernel, core fragments (with system.security and system.agents), client API
src/main.tsx          renders the workbench and the questions; starts the server halves where the launch configuration says
src/questions.tsx     the questions agents ask (ask-user), over any view
fragments/todos/      a todo list: list-todos (agent read), add-todo (agent write), clear-todos (not exposed)
fragments/chat/       the chat view of an agent session (the client API's agents)
fragments/model-proxy/ the model proxy: its secrets (client), the proxy (server/proxy.js) in its fragment DO
fragments/tally/      a server half placing its own A2UI surface, and its client half
fragments/planner/    an agent plugin only (agent aspect), offered by the catalog
scripts/              apps/notes' build and launch run on this folder
tests/                the seam-2 browser tests
```

`boot()` creates one slot bus for the kernel and system.security, system.security attended, system.commands with its gate, system.a2ui, and system.agents with the bus, system.security, the slot bus, the workbench's dialogs and notifications and system.a2ui's model (for `ask-user`) (the workbench's `describe` is its `describeView`), resolves system.agents' references to its module, activates the agent aspect after the client aspect (and both for every fragment resolving later), creates system.fragments' manager over the app's catalog (`archives/index.json`), its module opening the Fragments view for an agent's proposal, then installs the client API with `agents`. Sessions get the assistant's model: the proxy model (system.agents' `createProxyModel`, reaching model-proxy's server half through `BootOptions.modelProxy`, given by `main.tsx` in the launch configuration `browser`) while the key and endpoint are set, else the fake model. The rest is apps/notes' boot, trimmed: no placement or language picker.

## License

MIT. See [LICENSE](../../LICENSE).
