# apps

The demo applications of the platform (`notes`, `assistant`, `sandbox`), each with its own fragments and launch configurations. They are private and never published.

- [notes](notes): the shell and the fragment lifecycle. The workbench chrome, settings, English and French, a brand in light and dark, the three device modes, A2UI surfaces, host services and the vault; `notes-export` installed, upgraded and removed live; server halves under `/fragments/{id}/` on CellB in the browser, CellB on Node, `wrangler dev` and `celld dev`, with discovery, the HTTP and MCP endpoints, Move to a second host, tasks and host jobs.
- [assistant](assistant): agents. Sessions on a fake model whose tools are only agent-exposed commands, under the user's Allow/Ask/Block policy, approvals and `ask-user` questions from any view, a server half's own surface, agent plugins carried by fragments, and a provider key in the vault used only by the model proxy. It runs apps/notes' build and launch scripts.
- [sandbox](sandbox): untrusted code in an iframe on a random origin, in a CellB runtime of its own, reaching the system only through a broker whose grant (one folder, selected commands, proxied network) is shown on the page and empty by default; the sandbox can neither install a fragment nor read a secret.

The demos are specified in statewalker/statewalker-root#215. Each README's "What the tests show" maps its test steps to the features they show, and its "Acceptance" section maps the spec's criterion for that demo to the tests that cover it and links what is not covered yet.
