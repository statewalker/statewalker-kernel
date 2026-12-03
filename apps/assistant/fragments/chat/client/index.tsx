// The client half of the chat fragment: one agent session's events, the user's messages and the
// session's mode, through the client API's `agents` (system.agents). The session outlives the view:
// closing the view leaves the turn running, and reopening it shows the same session. With
// system.agents turned off, the view says so, and picks a session up once it is on again.
import { agents, type ClientAgentEvent, type ClientAgentSession } from "@statewalker/client.core";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
} from "@statewalker/ui.view.shadcn";
import { type FormEvent, useEffect, useState } from "react";

/** The session this view shows: the first one system.agents has, else a new one; none while off. */
function currentSession(): ClientAgentSession | undefined {
  if (!agents.available()) return undefined;
  return agents.sessions()[0] ?? agents.start();
}

const json = (value: unknown) => JSON.stringify(value ?? null);

/** One event as a line of the conversation. */
function line(event: ClientAgentEvent): { who: string; text: string } {
  switch (event.type) {
    case "user":
      return { who: "You", text: String(event.text) };
    case "assistant":
      return { who: "Agent", text: String(event.text) };
    case "tool-call":
      return { who: "Tool call", text: `${event.tool} ${json(event.input)}` };
    case "approval":
      return { who: "Waiting", text: `${event.tool} waits for your approval` };
    case "question":
      return { who: "Question", text: `${String(event.title)}: waits for your answer` };
    case "tool-result":
      return { who: "Tool result", text: `${event.tool} ${json(event.output)}` };
    case "tool-error":
      return { who: "Tool error", text: `${event.tool}: ${event.kind}: ${event.message}` };
    case "mode":
      return { who: "Mode", text: String(event.mode) };
    default:
      return { who: "Error", text: String(event.message) };
  }
}

export function ChatView() {
  const [session, setSession] = useState(currentSession);
  // system.agents turned off or on: drop the session, or start one.
  useEffect(
    () =>
      agents.observe(() => {
        setSession((shown) =>
          shown && agents.available() && agents.sessions().includes(shown)
            ? shown
            : currentSession(),
        );
      }),
    [],
  );
  if (!session)
    return (
      <Card className="m-4" data-testid="chat">
        <CardHeader>
          <CardTitle>Chat</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground text-sm" data-testid="chat-off">
            Agents are turned off. Turn them on in the Fragments view.
          </p>
        </CardContent>
      </Card>
    );
  return <SessionView key={session.id} session={session} />;
}

function SessionView({ session }: { session: ClientAgentSession }) {
  const [events, setEvents] = useState<readonly ClientAgentEvent[]>(() => session.events());
  const [busy, setBusy] = useState(() => session.busy());
  const [mode, setMode] = useState(() => session.mode());
  const [plugins, setPlugins] = useState(() => session.plugins());
  const [text, setText] = useState("");
  useEffect(
    () =>
      session.observe((all) => {
        setEvents(all);
        setBusy(session.busy());
        setMode(session.mode());
      }),
    [session],
  );
  // Plugins come and go with their fragments.
  useEffect(() => agents.observe(() => setPlugins(session.plugins())), [session]);

  const send = (event: FormEvent) => {
    event.preventDefault();
    const message = text.trim();
    if (!message || session.busy()) return;
    setText("");
    session.send(message).catch((error: unknown) => console.warn("[chat]", error));
  };

  return (
    <Card className="m-4" data-testid="chat">
      <CardHeader>
        <CardTitle>Chat</CardTitle>
        <p className="text-muted-foreground text-xs" data-testid="chat-tools">
          Model: {session.model}. Tools:{" "}
          {session
            .tools()
            .map((t) => t.id)
            .join(", ") || "none"}
        </p>
        <p className="text-muted-foreground text-xs" data-testid="chat-plugins">
          Plugins: {plugins.map((p) => p.id).join(", ") || "none"}
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ol className="flex flex-col gap-1 text-sm" data-testid="chat-events">
          {events.map((event, i) => {
            const { who, text: said } = line(event);
            return (
              <li key={i} data-type={event.type}>
                <span className="font-medium">{who}: </span>
                <span>{said}</span>
              </li>
            );
          })}
        </ol>
        <form className="flex gap-2" onSubmit={send}>
          <Input
            aria-label="Message"
            placeholder="call org.statewalker.todos/add-todo {&quot;text&quot;:&quot;milk&quot;}"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <Button type="submit" disabled={busy}>
            Send
          </Button>
        </form>
        <label className="flex items-center gap-2 text-sm">
          Mode
          <select
            aria-label="Mode"
            className="rounded border px-2 py-1"
            value={mode}
            onChange={(e) => session.setMode(e.target.value)}
          >
            {agents.modes.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
      </CardContent>
    </Card>
  );
}
