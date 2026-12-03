# apps

The demo applications of the platform (`notes`, `assistant`, `sandbox`), each with its own fragments and launch configurations. They are private and never published.

So far: [notes](notes), the shell tracer and the workbench chrome (the kernel with system.commands and system.workbench, a client-only notes fragment reaching its commands through menus, the palette and keybindings, a dialog and a notification, its own brand in light and dark through system.appearance, its baseline fragments and default layout from `application.json`, the phone, tablet and desktop modes with layouts kept per mode in system.profile, and the browser tests); [assistant](assistant), the agents tracer (system.agents' sessions on a fake model, only agent-exposed commands as tools, the user's Allow/Ask/Block policy, approvals as a dialog and a notification from any view, and a minimal chat fragment), on the same three launch configurations as notes, whose scripts it runs.

[sandbox](sandbox): untrusted code in an iframe on a random origin, in a CellB runtime of its own, reaching the system only through a broker whose grant (one folder, selected commands, proxied network) is shown on the page and empty by default; the sandbox can neither install a fragment nor read a secret.

The demos are specified in statewalker/statewalker-root#215.
