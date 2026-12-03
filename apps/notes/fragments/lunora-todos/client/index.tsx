// The client half of lunora-todos (statewalker/statewalker-root#532): the Todos view, rendered with
// Lunora's React hooks against the fragment's server half, and the commands generated from the
// Lunora app's procedures (procedures.gen.ts). A todo added here reaches every other tab through
// Lunora's live query, over a WebSocket to the fragment DO. React, the shadcn primitives and the
// client API come from the shell's import map; Lunora's client is bundled here.
import { LunoraProvider, useMutation, useQuery } from "@lunora/react";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
} from "@statewalker/ui.view.shadcn";
import { type FormEvent, useState, useSyncExternalStore } from "react";
import { lastCall, lunora, ref, server } from "./rpc.js";

export * from "./procedures.gen.js";

interface Todo {
  readonly _id: string;
  readonly text: string;
  readonly done: boolean;
}

const LIST = ref("todos:list");
const ADD = ref("todos:add");
const TOGGLE = ref("todos:toggle");

function Todos() {
  const todos = useQuery(LIST, {}) as readonly Todo[] | undefined;
  const add = useMutation(ADD);
  const toggle = useMutation(TOGGLE);
  const [text, setText] = useState("");
  const last = useSyncExternalStore(lastCall.subscribe, lastCall.get);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    if (!value) return;
    setText("");
    void add.mutate({ text: value });
  };
  return (
    <CardContent className="flex flex-col gap-3">
      <form onSubmit={submit} className="flex gap-2">
        <Input
          aria-label="Todo"
          placeholder="Add a todo"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Button type="submit">Add</Button>
      </form>
      {add.error && (
        <p role="alert" className="m-0 text-sm text-destructive">
          {add.error.message}
        </p>
      )}
      {todos && (
        <p data-testid="todos-count" className="m-0 text-xs text-muted-foreground">
          {todos.length} todos
        </p>
      )}
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
        {todos?.map((todo) => (
          <li key={todo._id} data-testid="todo" className="flex items-center gap-2">
            <input
              type="checkbox"
              aria-label={todo.text}
              checked={todo.done}
              onChange={() => void toggle.mutate({ id: todo._id, done: !todo.done })}
            />
            <span className={todo.done ? "line-through" : ""}>{todo.text}</span>
          </li>
        ))}
      </ul>
      {last && (
        <p data-testid="last-command" className="m-0 text-xs text-muted-foreground">
          {last.path}: {Array.isArray(last.result) ? `${last.result.length} items` : "done"}
        </p>
      )}
    </CardContent>
  );
}

export function TodosView() {
  return (
    <Card data-testid="todos-view" className="m-4">
      <CardHeader>
        <CardTitle>Todos (Lunora)</CardTitle>
      </CardHeader>
      {server.available() ? (
        <LunoraProvider client={lunora()}>
          <Todos />
        </LunoraProvider>
      ) : (
        <CardContent>
          <p role="alert" className="m-0 text-sm text-destructive">
            Lunora todos needs its server half, which does not run here.
          </p>
        </CardContent>
      )}
    </Card>
  );
}
