// The handlers of system.fragments' commands, bound to the manager: what its client module's
// references (`./index.js`) resolve to in the host, beside the manager view.
import type { FragmentManager, ProposalOutcome } from "./manager.js";

export interface FragmentsCommands {
  /**
   * `system.fragments/propose-install`: an agent proposes installing a catalog fragment. The
   * command always asks the user first (its agent exposure's `ask: "always"`); once allowed, the
   * manager view opens on the proposal's consent screen, and the call answers how it ended.
   */
  readonly proposeInstall: (input: {
    id: string;
    reason?: string;
  }) => Promise<{ outcome: ProposalOutcome }>;
}

export function fragmentsCommands(
  manager: FragmentManager,
  options: { readonly open?: () => void } = {},
): FragmentsCommands {
  return {
    async proposeInstall({ id, reason }) {
      // The user allowed the call (it always asks): show them the manager view, where the
      // proposal's consent screen opens once its archive is read.
      options.open?.();
      return { outcome: await manager.propose(id, reason === undefined ? {} : { reason }) };
    },
  };
}
