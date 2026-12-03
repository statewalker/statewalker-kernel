# system.agents

## What it is

The core fragment that runs agent sessions. A session's tools are the commands fragments expose to agents (the `agent` exposure on system.commands' `commands` point), projected as harness tools; each turn runs on the session's model, a fake one by default; every tool call goes through system.security's gate with a capability issued to the session, under the user's Allow/Ask/Block policy. It streams each session's events, offers mode switching, raises every approval the gate waits on as the workbench's dialog and notification at once, wherever the user is, and lets agents ask the user (`system.agents/ask-user`) through A2UI surfaces placed with system.a2ui. It opens the `agent-context` point in its client aspect and the `agent-plugins` and `tools` points in its agent aspect: fragments' agent plugins (instructions, skills, agents) join every session while their fragment is there, and views describe themselves to an agent only when it asks (`system.workbench/get-context`). It is the one core fragment that can be disabled (the platform then runs without agents), and a private workspace package, `@statewalker/system.agents`, with no React, no DOM and no Node built-ins.

## Why it exists

ADR `2026-11-21-commands-exposures-and-agents` (statewalker-root) makes agent tools ordinary harness tools projected from `agent`-exposed commands, and `system.agents` the plumbing that mounts them, streams session events, shows approvals and questions from any view (a notification plus a dialog) and offers mode switching, with the chat UI a separate fragment. ADR `2026-11-20-kernel-and-core-fragments` gives it the `agent-plugins`, `tools` and `agent-context` points, and makes it the only core fragment that can be disabled. Spec statewalker-root#215 (user stories 23, 35, 36 and 64) asks for agents that use only the commands a fragment exposes and the user's policy allows, and approvals that reach the user from any view. Its tracer (statewalker-root#269) brought sessions, tools, policy and approvals end to end on a fake model; statewalker-root#270 added `ask-user` and its A2UI surfaces; agent plugins and workbench context (statewalker-root#271) and a real model behind a proxy (statewalker-root#272, the proxy model) build on it.

## How to use

```ts
import {
  createFakeModel,
  createSystemAgents,
  SYSTEM_AGENTS_ID,
  systemAgentsArchive,
} from "@statewalker/system.agents";
```

| Export | Provides |
| --- | --- |
| `systemAgentsArchive`, `SYSTEM_AGENTS_ID`, `AGENT_PLUGINS_POINT`, `TOOLS_POINT`, `AGENT_CONTEXT_POINT` | The fragment's files (`fragment.jsonc`, `fragment.client.jsonc`, `fragment.agent.jsonc`), for `createKernel({ core })`. |
| `createSystemAgents({ commands, security, slots, model?, dialogs?, notifications?, surfaces?, locale? })` → `{ agents, module, activate, activateAgent, describeView }` | The fragment's code, held by the host: the bus, system.security (it issues the sessions' capabilities), the kernel's slot bus (where system.security publishes its approvals), the model of new sessions (`createFakeModel()` by default), the workbench's dialogs and notifications (approvals are raised there), and system.a2ui's model (`surfaces`: ask-user places its surfaces there). `module` is the fragment's client module: the host resolves system.agents' references (`./index.js`) to it, so `ask-user` runs in its process. |
| `activateAgent(context)`, `describeView(view)` | The agent aspect's activator body (follows `agent-plugins`); what `view` tells an agent (`{ description?, state? }`, undefined when nothing describes it or the fragment is inactive), for the workbench's `describe`. |
| `Agents` | `modes`, `available()`, `plugins()`, `start({ model?, mode? })`, `sessions()`, `session(id)`, `observe(listener)`, `questions()`, `observeQuestions(listener)`, `dismissQuestion(id)`. `start` throws while the fragment is inactive; `available()` says whether it is. |
| `AgentQuestion`, `AskUserInput`, `AskUserResult`, `QuestionSurfaces`, `ASK_USER_COMMAND`, `askUserInputSchema`, `askUserOutputSchema` | `ask-user`: a question waiting for the user, the tool's input and result, the part of system.a2ui's model it uses, and its schemas. |
| `AgentSession` | `id`, `model`, `mode()`, `setMode(mode)`, `tools()`, `plugins()`, `events()`, `observe(listener)`, `busy()`, `send(text)` (resolves once the turn ends), `close()`. |
| `AgentEvent`, `AgentMode`, `AgentTool`, `AGENT_MODES` | The events of a session, its modes (`default`, `read-only`) and the tools it offers. |
| `AgentModel`, `ModelRequest`, `ModelStep`, `ModelMessage`, `ModelTool`, `ModelToolCall`, `createFakeModel()` | The model a session runs on, and the fake one. |
| `createProxyModel({ url, fetch?, id? })`, `ProxyModelOptions` | A model behind a model proxy that holds the provider's key ("The proxy model"). |
| `AgentPlugin`, `AgentSkill`, `AgentDefinition`, `ViewDescription`, `pluginOf`, `describeView(extensions, view)` | The plugins as sessions see them; a view's description. |
| `showApprovals({ slots, security, dialogs?, notifications? })`, `Requests`, `inputText(input)` | The approvals UI on its own (what `activate` runs). |

## Examples

The host wires it beside system.security, on one slot bus, and gives the client API its sessions:

```ts
const slots = new Slots();
const security = createSystemSecurity({ slots, attended: true });
const commands = createSystemCommands({ gate: security.gate });
const workbench = createSystemWorkbench({ commands: commands.bus /* , … */ });
const agents = createSystemAgents({
  commands: commands.bus,
  security,
  slots,
  dialogs: workbench.workbench.dialogs,
  notifications: workbench.workbench.notifications,
});
const kernel = createKernel({
  platform,
  slots,
  core: [systemCommandsArchive, systemSecurityArchive, systemAgentsArchive, systemWorkbenchArchive],
  activators: {
    client: (fragment, context) =>
      fragment.id === SYSTEM_AGENTS_ID ? agents.activate(context) : /* … */ undefined,
    agent: (fragment, context) =>
      fragment.id === SYSTEM_AGENTS_ID ? agents.activateAgent(context) : undefined,
  },
});
// The workbench's get-context reads views' descriptions through system.agents, on request only:
// createSystemWorkbench({ /* … */ describe: (view) => agents.describeView(view) })
installClient({ commands: commands.bus, agents: agents.agents /* , … */ });
```

For `ask-user`, the host also gives system.a2ui's model (`surfaces: a2ui.a2ui`), resolves system.agents' references to `agents.module`, and shows the questions over any view (apps/assistant's `src/questions.tsx`):

```tsx
const a2ui = createSystemA2ui({ commands: commands.bus });
const agents = createSystemAgents({ /* … */ surfaces: a2ui.a2ui });
// resolvers.module: system.agents → agents.module[ref.export]

function QuestionsView({ agents }: { agents: Agents }) {
  const [questions, setQuestions] = useState(() => agents.questions());
  useEffect(() => agents.observeQuestions(setQuestions), [agents]); // following them: attended
  return questions.map((q) => (
    <section key={q.id} role="dialog" aria-label={q.title}>
      <A2uiSurfaceView surfaceId={q.surfaceId} />
      <button onClick={() => agents.dismissQuestion(q.id)}>Dismiss</button>
    </section>
  ));
}
```

A chat view (another fragment) reaches the sessions through the client API:

```ts
import { agents } from "@statewalker/client.core";

const session = agents.sessions()[0] ?? agents.start();
session.observe((events) => render(events));
await session.send('call org.statewalker.todos/add-todo {"text":"milk"}');
session.setMode("read-only");
```

## Internals

### Sessions and turns

A session keeps the conversation in a provider-neutral form (`ModelMessage`: user, assistant with tool calls, tool results) and its events. `send(text)` runs one turn: up to eight model steps, each given the tools the session offers at that step. A step that answers with tool calls runs them one after the other and asks the model again with their results; a step that answers with text ends the turn. A session runs one turn at a time (`send` rejects while `busy()`), and `close()` (or the fragment's deactivation) ends it: its capability is revoked, so a call waiting on an approval is refused at once, and its model call is aborted.

`observe` is called at once, after each event and once more when the turn ends, so a view following `busy()` sees it change. The events are:

| Event | When |
| --- | --- |
| `user`, `assistant` | The user's message; the model's text. |
| `tool-call` | The model asked for a tool: `tool` (its identity, or the name given when it is not a tool), `name`, `input`. |
| `approval` | The call waits on the user (system.security's approval id): from `approvalsSlot`, the approvals whose principal is this session. |
| `question` | The call (`ask-user`) waits on the user's answer to a question: `question` (its id) and `title`. |
| `tool-result`, `tool-error` | The call's output; or why it failed: `unknown-tool` (not offered), else the bus's kind (`forbidden` for a refusal by the gate, `invalid-input`, `declared-error`, …) with its message. The model gets the same, as a tool result marked as an error. |
| `mode` | The mode changed. |
| `error` | The turn failed (the model threw), or ran out of steps. |

### Tools

The tools are recomputed from the bus at each step: `harnessTools(bus.list())` (system.commands' projection of the `agent`-exposed commands), each with its identity (`<fragment-id>/<command-id>`), its provider-safe name, its description in the session's locale, its action kind and its closed input schema. A command without an `agent` exposure is never offered, whatever the policy, and a fragment's commands leave the tools when it is disabled. The `default` mode offers every agent-exposed command; `read-only` only those whose action is `read`.

A tool call names a tool by its provider-safe name. One the session did not offer at that step (unexposed, gone, or outside the mode) is refused as `unknown-tool` and never reaches the bus. An offered one is called on the bus as the session: `{ caller: { capability } }`.

### Capabilities and the policy

At each model step the session holds one capability, issued by system.security to `{ kind: "agent", id: <session id> }` with exactly `tools.use:<id>` for each tool offered at that step, and revoked when the next step starts, the turn ends or the session closes. The gate then applies what system.security applies to every agent: the command must be `agent`-exposed, the capability must grant it, and the user's policy decides (Allow runs it, Block refuses it `forbidden`, Ask suspends it until the user answers). The policy is system.security's (`setPolicy`); system.agents adds nothing to it.

### Approvals from any view

While active, system.agents follows system.security's `approvalsSlot`. Each new approval is raised at once as the workbench's notification `system.agents/approval-requested` (severity `warning`) and dialog `system.agents/approval`, both declared in this fragment's `fragment.client.jsonc`, both with Allow and Deny, their texts filled from `tool`, `principal` (`agent <session id>`), `input` (JSON, cut to 200 characters), `action` and `reason`. The workbench shows them over any view. Allow or Deny in either answers system.security and dismisses the other. Dismissing one (Escape, the close button) leaves the other open, so an agent never waits unnoticed; dismissing both denies the call, so a turn never waits on an approval nobody can see. An approval that leaves the slot otherwise (answered through the API, refused on revocation or deactivation) dismisses both. Approvals of every principal are shown (agents, peers and sandboxes share the gate), and deactivating system.agents dismisses what it raised.

### Asking the user (`ask-user`)

Humans are tools (ADR `2026-11-21-commands-exposures-and-agents`, §6). `system.agents/ask-user` is a command of this fragment (declared in `fragment.client.jsonc`, its handler `module.askUser`), exposed to agents as a `read`, so the `read-only` mode offers it too; like every tool, it is offered and called through the gate under the user's policy. It takes either:

- a **question schema**: `title?`, `question?` and `fields?` (by name: `type` `string`, `number` or `boolean`, `label?`, `default?`; at most 20). system.agents generates the form: the question as a `Text`, a `TextField` (or a `CheckBox`) bound to `/<name>` per field (one text field `answer` when there are no fields), and a Submit button;
- or **an A2UI surface of its own**: `title?` and `surface: { components, dataModel? }`, components of the platform's catalog, one with id `root`. Any of its buttons' actions answers.

The surface is placed in system.a2ui as the agent's surface (`origin: "agent"`, the session's capability as its `caller`, so its catalog components' events go through the gate as the agent), under the id `ask-<question id>`, with system.agents as its sender (`process`'s `onAction`). system.a2ui validates it strictly: a surface with an unknown component, raw HTML or an undeclared prop is not shown at all, and the agent gets `refused` with the reasons.

The result is the answer: `{ status: "answered", action, context?, values }` (`values` is the surface's data model when answered: the form's values by field name, numbers as numbers), `{ status: "dismissed" }` (the user dismissed it, or the surface was removed), `{ status: "unavailable", reason }` or `{ status: "refused", errors }`. Answered or dismissed, the surface goes (from the dock too).

The questions waiting are listed by `questions()` and followed by `observeQuestions`: a view showing them follows them. **Headless**, with no such view (or no `surfaces` given), nobody can answer: `ask-user` answers `unavailable` at once, never waiting. A session closing, or system.agents deactivating, withdraws its questions and their surfaces.

### The fake model

Every host runs it by default, with no account and no network. It is deterministic:

- `call <tool> [<json>]` calls `<tool>` (its identity or its provider-safe name) with the JSON input (`{}` by default); a tool it was not offered is called under the name given, so the session refuses it. Input that is not JSON is answered with text.
- After a tool result: `<tool identity>: <result JSON>`, or `<tool> failed: <message>`.
- `tools`: `Tools: ` and the identities of the tools offered.
- `plugins`: `Plugins: ` and the identities of the agent plugins given, or `none`.
- Anything else: `You said: <text>`.

A real model implements `AgentModel` (`next({ messages, tools, plugins?, signal })` → `{ text?, toolCalls? }`; `plugins` are the agent plugins of the moment, whose instructions and skills it gives the model as it sees fit) and is given to `createSystemAgents({ model })` or `start({ model })`.

### The proxy model

`createProxyModel({ url, fetch? })` is the model of a provider reached through a model proxy (statewalker-root#272): each step is posted to `url` as JSON `{ messages, tools }`, with no credential (no `authorization` header, `credentials: "omit"`), and the turn's signal, so closing the session aborts it. The proxy, on the host's side, holds the provider's key and adds it; it answers the step, `{ text?, toolCalls? }`, which is checked before the session uses it (anything else fails the turn), or an error `{ error }` reported by its message. So the key is in no session, tool call, event or message. apps/assistant's `model-proxy` fragment is such a proxy: its server half gets the key from the vault as an env binding.

### The points

- **`agent-plugins`** (agent aspect): `{ name, description?, instructions?, skills?: [{ name, description?, instructions }], agents?: [{ name, description?, instructions?, mode? }] }`, closed. A fragment carries a plugin in its own `fragment.agent.jsonc` (its `fragment.jsonc` lists the `agent` aspect); it is live while the fragment is resolved and system.agents' agent aspect is active, so it joins every session when the fragment is installed or enabled and leaves when it is disabled or removed (statewalker-root#271). `plugins()` gives them as `AgentPlugin` (`id` is `<fragment-id>/<name>`), and every model step gets them (`ModelRequest.plugins`). Plugins are data: nothing a plugin declares runs code or widens a session's tools, which stay the agent-exposed commands under the gate. The consent screen lists a fragment's plugins before it is installed (system.fragments).
- **`tools`** (agent aspect): `{ name, description? }`, reserved for plugins' own tools beside the commands. Nobody reads it yet: a tool that is not a command would need a gate of its own first.
- **`agent-context`** (client aspect, beside the views): `{ view, description? }` plus an optional reference (a client module export called with `{ view }`, reporting the view's state). `describeView(view)` answers from the first contribution of the view's own fragment naming it (a fragment cannot describe another's view), and only when called: system.workbench's `get-context`, the read tool agents call, is its one caller. Nothing about the workbench is pushed into a session.

### Turning it off

system.agents is the one core fragment the kernel lets the user disable (system.fragments' view lists it under "Platform"), and the kernel keeps it disabled across restarts. Disabled, its aspects deactivate: sessions are closed and their capabilities revoked, approvals it raised are dismissed, plugins leave, `available()` is false and `start` throws, `describeView` answers nothing, and `get-context` lists no view. Everything else works without it (apps/notes and the assistant's other views have tests for it).

### Correspondence with the harness (statewalker-ai)

The harness packages (`ai-sessions`, `ai-definitions`, `ai-access`) are not on npm, so this fragment follows their model without depending on them: tools are the harness tool documents system.commands projects; the capability is attenuable Biscuit, one per session, narrowed to the tools offered; the modes are a first cut of the harness's (no rule layers, no "approve for this session"); approvals are the gate's, answered once. `ask-user` stands for the harness's `input_requests`: a request for the user's input, its answer the tool's result, "unavailable" when nobody can answer.

### Threat model

**What is protected:** the user's commands, from the agent sessions and the models driving them. **How:**

| Property | How | Tests |
| --- | --- | --- |
| Only agent-exposed commands are tools | Tools come from `harnessTools`, which skips commands without an `agent` exposure; a call to any other name is refused before the bus; the gate refuses an unexposed command for an agent principal anyway. | `sessions.test.ts` "tools", "refuses an unexposed command"; the assistant's e2e |
| The user's policy decides | Every call carries the session's capability, so it goes through system.security's gate: Block refuses, Ask suspends. | `sessions.test.ts` "the user's policy"; the assistant's e2e |
| Least authority per step | The capability grants only the tools offered at that step, and is revoked after it. | `sessions.test.ts` "each step's capability grants only the tools offered then" |
| An approval is never missed | It is raised as a dialog and a notification at once; dismissing one keeps the other; dismissing both denies it. | `approvals.test.ts` |
| Agents never get the provider's key | The proxy model sends no credential; the proxy holds the key and cuts it out of what it answers. No tool reads secrets. | `proxy-model.test.ts`; the assistant's `model-proxy.test.ts` and `vault-key.e2e.test.ts` |
| Plugins and context add no authority | A plugin is data given to the model; the tools stay the agent-exposed commands. A view's state is read only through `get-context`, a read tool under the policy. | `plugins.test.ts`, `context.test.ts` "runs no view code and sends nothing to the model unless asked" |
| No authority left behind | Closing a session or deactivating the fragment revokes its capability and refuses its waiting calls. | `sessions.test.ts` "a capability lives for one turn", "the fragment's lifecycle" |
| An agent's question injects no code | `ask-user`'s surface goes through system.a2ui's strict validation as an agent's surface; a refused one is not shown; its events run as the agent | `ask-user.test.ts` "refuses an agent surface with an unknown component or raw HTML"; the assistant's `surfaces.e2e.test.ts` |
| A question never waits unseen | Without a view following the questions, `ask-user` answers `unavailable`; closing the session or deactivating withdraws it | `ask-user.test.ts` "headless …", "closing the session withdraws …", "deactivating …" |

**Not covered yet:** the policy and the sessions live in memory; sessions run in the page, so a reload ends them; tool outputs are given to the model as they come, unredacted.

### Dependencies

- `@statewalker/kernel.core`: the activation context, the archive type.
- `@statewalker/system.commands`: the bus, the harness tool projection and provider-safe names, `toolPermission`.
- `@statewalker/system.security`: capabilities, the approvals slot and their answers.
- `@statewalker/shared-slots`: following the approvals.
- system.a2ui's model, given by the host (`surfaces`), typed structurally (`QuestionSurfaces`): no dependency; the tests use `@statewalker/system.a2ui` (a dev dependency).

## License

MIT. See [LICENSE](../../LICENSE).
