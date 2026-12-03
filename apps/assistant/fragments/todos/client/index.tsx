// The client half of the todos fragment: the todos view and its three commands' handlers. The list
// lives in the page. React, the shadcn primitives and the client API come from the shell's import
// map, never bundled here.
import { commands } from "@statewalker/client.core";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@statewalker/ui.view.shadcn";
import { useSyncExternalStore } from "react";

let items: readonly string[] = [];
const listeners = new Set<() => void>();

function set(next: readonly string[]) {
  items = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function listTodos(): { items: string[] } {
  return { items: [...items] };
}

export function addTodo({ text }: { text: string }): { count: number } {
  set([...items, text]);
  return { count: items.length };
}

/** What the view tells an agent that asks (system.workbench/get-context): the items, nothing else. */
export function todosContext(): { items: string[] } {
  return { items: [...items] };
}

export function clearTodos(): Record<string, never> {
  set([]);
  return {};
}

export function TodosView() {
  const list = useSyncExternalStore(subscribe, () => items);
  return (
    <Card className="m-4" data-testid="todos">
      <CardHeader>
        <CardTitle>Todos</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {list.length === 0 ? (
          <p className="text-muted-foreground text-sm">Nothing to do.</p>
        ) : (
          <ul className="list-disc pl-5" data-testid="todo-items">
            {list.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        )}
        <div>
          {/* The user may clear the list; no agent can: clear-todos is not agent-exposed. */}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void commands.call("org.statewalker.todos/clear-todos")}
          >
            Clear
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
