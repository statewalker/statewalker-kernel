// The questions agents ask the user (system.agents/ask-user), over whatever view is showing: each
// is an A2UI surface of system.a2ui, with its "Pop out" control (into the workbench's dock) and a
// Dismiss button. While this view follows system.agents' questions, the user can answer them, so
// ask-user shows them; without it (headless), ask-user answers "unavailable".

import { A2uiSurfaceView } from "@statewalker/system.a2ui/client";
import type { AgentQuestion, Agents } from "@statewalker/system.agents";
import { useEffect, useState } from "react";

export function QuestionsView({ agents }: { agents: Agents }) {
  const [questions, setQuestions] = useState<readonly AgentQuestion[]>(() => agents.questions());
  useEffect(() => agents.observeQuestions(setQuestions), [agents]);
  if (questions.length === 0) return null;
  return (
    <div className="app-questions" data-testid="questions">
      {questions.map((question) => (
        <section
          key={question.id}
          className="app-question"
          role="dialog"
          aria-label={question.title}
          data-question={question.id}
        >
          <header className="app-question-header">
            <strong>{question.title}</strong>
            <button
              type="button"
              className="app-question-dismiss"
              onClick={() => agents.dismissQuestion(question.id)}
            >
              Dismiss
            </button>
          </header>
          <A2uiSurfaceView surfaceId={question.surfaceId} />
        </section>
      ))}
    </div>
  );
}
