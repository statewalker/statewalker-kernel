// Approvals from any view: every call system.security suspends on the user's Ask is raised as the
// workbench's dialog and notification at once, wherever the user is. Either answer settles it and
// dismisses the other; dismissing one leaves the other open, so an agent never waits unnoticed,
// and dismissing both denies the call; an approval settled elsewhere (the API, a revoked capability) dismisses both.
import type { Slots } from "@statewalker/shared-slots";
import {
  type ApprovalRequest,
  approvalsSlot,
  type SystemSecurity,
} from "@statewalker/system.security";
import { APPROVAL_DIALOG, APPROVAL_NOTIFICATION, SYSTEM_AGENTS_ID } from "./archive.js";

/** The workbench's dialogs or notifications, as system.agents raises and dismisses them. */
export interface Requests {
  show(
    id: string,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly action?: string }>;
  pending(): readonly { readonly request: number }[];
  answer(request: number, answer: { readonly action?: string }): void;
}

/** How much of a call's input an approval shows. */
const INPUT_LIMIT = 200;

/** The input as the approval shows it: JSON, cut to a readable length. */
export function inputText(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? "nothing";
  } catch {
    text = String(input);
  }
  return text.length > INPUT_LIMIT ? `${text.slice(0, INPUT_LIMIT - 1)}…` : text;
}

/** Raise each approval request in `requests` with `id`; returns the request's number. */
function raise(
  requests: Requests,
  id: string,
  params: Readonly<Record<string, unknown>>,
  onAnswer: (action: string | undefined) => void,
): number | undefined {
  const before = new Set(requests.pending().map((p) => p.request));
  requests.show(`${SYSTEM_AGENTS_ID}/${id}`, params).then(
    (answer) => onAnswer(answer.action),
    (error: unknown) => console.warn(`[system.agents] ${id} not shown:`, error),
  );
  // `show` queues its request at once: the new pending number is this one.
  return requests.pending().find((p) => !before.has(p.request))?.request;
}

export function showApprovals(options: {
  readonly slots: Slots;
  readonly security: Pick<SystemSecurity, "answer">;
  readonly dialogs?: Requests;
  readonly notifications?: Requests;
}): () => void {
  const { slots, security, dialogs, notifications } = options;
  /** The raised requests of each approval still waiting: where, and their numbers. */
  const raised = new Map<string, { requests: Requests; request: number | undefined }[]>();

  const dismiss = (approval: string) => {
    for (const { requests, request } of raised.get(approval) ?? []) {
      if (request !== undefined) requests.answer(request, {});
    }
    raised.delete(approval);
  };

  const open = (approval: ApprovalRequest) => {
    const params = {
      tool: approval.command,
      principal: `${approval.principal.kind} ${approval.principal.id}`,
      input: inputText(approval.input),
      action: approval.action,
      reason: approval.reason,
    };
    const entries: { requests: Requests; request: number | undefined }[] = [];
    raised.set(approval.id, entries);
    let dismissed = 0;
    const onAnswer = (picked: string | undefined) => {
      if (!raised.has(approval.id)) return;
      let action: "allow" | "deny";
      if (picked === "allow" || picked === "deny") action = picked;
      else {
        // Dismissed: the other stays open. Dismissed everywhere: nobody will answer, so the call
        // is denied (fail-closed) rather than left waiting where the user can no longer see it.
        dismissed += 1;
        if (dismissed < entries.length) return;
        action = "deny";
      }
      // Answered: the call goes on (or is refused), and the other leaves.
      security.answer(approval.id, action);
      dismiss(approval.id);
    };
    for (const [requests, id] of [
      [notifications, APPROVAL_NOTIFICATION],
      [dialogs, APPROVAL_DIALOG],
    ] as const) {
      if (!requests) continue;
      entries.push({ requests, request: raise(requests, id, params, onAnswer) });
    }
  };

  const stop = slots.observe(approvalsSlot, (approvals: ReadonlyMap<string, ApprovalRequest>) => {
    for (const id of [...raised.keys()]) if (!approvals.has(id)) dismiss(id);
    for (const [id, approval] of approvals) if (!raised.has(id)) open(approval);
  });
  return () => {
    stop();
    for (const id of [...raised.keys()]) dismiss(id);
  };
}
