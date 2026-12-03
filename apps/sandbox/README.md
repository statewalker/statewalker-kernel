# apps/sandbox

## What it is

The sandbox demo of the platform (spec statewalker/statewalker-root#215, ticket statewalker/statewalker-root#273), private. Code written by the user or an agent runs only in a sandbox: here, an iframe on a random origin with a CellB runtime of its own, reaching the system only through a broker over a `MessagePort`. The sandbox's grant (one folder of the workspace, selected commands, proxied network to selected origins) is deny-by-default, shown on the page at all times, and expressed for commands in system.security's capability model, as agent sessions' grants are. A sandbox never installs a fragment and never sees a secret.

The page boots the kernel with `system.profile` (the user's profile in `localStorage` under `org.statewalker.apps.sandbox:`, and its vault), `system.commands` gated by `system.security`, and one app fragment, `notebook` (`org.statewalker.notebook`: `list-notes`, a read, and `add-note`, a write, its notes in memory). It opens one sandbox and shows four panels: the sandbox and its origin, its grant, a script editor with the sandbox's answer, and the notebook's notes.

## Why it exists

ADR `2026-11-19-code-kinds-and-trust` (statewalker-root) puts untrusted code in sandboxes only: in the browser, an iframe on a random origin which may hold its own CellB runtime; a sandbox reaches the system only through a broker; its grants are deny-by-default, visible to the user, and use the harness's capability model, so agents and sandboxes share one security system. Turning sandboxed code into a fragment takes a deliberate, consented install, which a sandbox cannot start. Fragment secrets (statewalker-root#265) reach server halves as env bindings; a sandbox gets neither the values nor the vault.

## How to run it

From the repository root, after `pnpm install`:

1. `pnpm --filter "@statewalker/sandbox.app..." run build`: builds the app and the packages it uses into `apps/sandbox/dist/`.
2. `pnpm --filter @statewalker/sandbox.app start`: serves `dist/` on http://127.0.0.1:4180/ (`PORT` changes it). Open that address: the sandbox opens on `http://sbx-<16 hex digits>.localhost:4180/`, which browsers resolve to the loopback, so the same server answers it. Elsewhere than the loopback, the page needs an origin template in `index.html`'s `<meta name="sandbox-origin">`, `{id}` in its host name (`https://{id}.sandbox.example-usercontent.org`, behind a wildcard DNS name and certificate); without one, no sandbox opens.
3. `pnpm --filter @statewalker/sandbox.app test`: the broker and origin tests, and the browser tests against `dist/` (build first; Chromium for the pinned `playwright`: `pnpm --filter @statewalker/sandbox.app exec playwright install chromium` once).

A script is a Worker module. `env.BROKER` is the broker, and the global `fetch` goes through it:

```js
export default {
  async fetch(request, env) {
    const notes = await env.BROKER.call("org.statewalker.notebook/list-notes", {});
    const text = await env.BROKER.readFile("hello.txt"); // in the granted folder
    const status = (await fetch("https://api.example.org/data")).status; // a granted origin
    return Response.json({ notes, text, status });
  },
};
```

A refused call rejects with an error whose `code` says why: `forbidden` (outside the grant), `not-found`, `bad-request`, `unknown-operation`, or a command's own error kind.

`window.sandboxApp` holds the bus, the vault, the broker (`grant()`, `setGrant(grant)`) and the sandbox (`run(code)`), for the console and the tests.

## What the tests show

`tests/broker.test.ts` (the broker's port protocol, with the real kernel, system.commands and system.security; the test holds the sandbox's end of a `MessageChannel`, through the runtime's client and as a raw port):

| Test | Property |
| --- | --- |
| "the grant is empty by default" | Deny-by-default |
| "refuses every command while nothing is granted", "passes a granted command and refuses the others", "refuses a command again once the grant drops it" | Commands through system.security, with a capability naming only the granted commands, re-issued (and the old one revoked) on every change |
| "never grants a system fragment's command", "refuses a malformed command id" | No install, no vault, no security through a grant |
| "the folder" | No folder, no files; the folder is the sandbox's `/`; `..` (with `/` or `\`) refused; a folder must be an absolute path |
| "the network" | No origin, no request; only granted origins; no credentials, no redirects; entries must be http(s) origins |
| "what the sandbox sends on the raw port" | Unknown operations (`install`, `secret`, `__proto__`…) and malformed requests refused |
| "closing" | A closed sandbox's capability is revoked |

`tests/origin.test.ts`: a random `sbx-<id>.localhost` origin on the loopback, new for every sandbox; a configured template elsewhere; never the shell's origin, never a template without `{id}` in its host name.

`tests/sandbox.e2e.test.ts` (seam 2) opens the built app in Chromium:

| Test step | Acceptance criterion |
| --- | --- |
| The iframe's origin is `http://sbx-<16 hex>.localhost:<port>`, not the page's, and another one in another page; its `sandbox` attribute is `allow-scripts allow-same-origin`. A script answers from CellB (`runtime: "cellb"`, a Worker `Request`), its `self.origin` is the iframe's, `parent.document` throws `SecurityError`, its storage is empty | A user script runs in a random-origin iframe with its own runtime |
| With nothing granted, `list-notes`, `add-note`, a file read and a proxied `fetch` are refused (`forbidden`), and an `XMLHttpRequest` is blocked by the page's CSP. Granting `list-notes`, `/projects/demo` and the server's origin in the page: `list-notes`, the file and the `fetch` pass; `add-note`, a path out of the folder and the XHR are still refused; the notebook is unchanged | Calls outside the grant are refused by the broker; granted ones pass |
| The grant panel shows "none" for the folder, the commands and the network; the notebook's two commands are offered unchecked, and no system command; granting each one shows it | The grant is visible in the UI and empty by default |
| With a secret in the unlocked vault: granting `system.fragments/install`, `system.profile/read-secret` or `system.security/issue` throws `SandboxGrantError`. A script that takes the broker's raw port (by patching `MessagePort.prototype.postMessage`) asks for `install` and `secret`: `unknown-operation`; a call to a system command is `forbidden`; `parent.sandboxApp` throws; its `localStorage` and IndexedDB are empty; `env` holds only `BROKER`. The answer never contains the secret, and the installed fragments are unchanged | The sandbox cannot install a fragment or read a secret |

`tests/proxied-fetch.test.ts`: the sandbox's global `fetch` answers with the broker's response, and a null-body status (204, 205, 304) without a body instead of throwing.

## Acceptance (spec statewalker/statewalker-root#215)

Criterion 4 of the spec, with the tests that cover it (all pass on `main` in CI, in the `ci` job, in Chromium):

| Criterion 4 item | Tests |
| --- | --- |
| A user script runs in a random-origin iframe with its own runtime | `sandbox.e2e` "runs a user script in an iframe on a random origin, in a runtime of its own"; `origin.test` |
| Calls outside its grant are refused by the broker | `sandbox.e2e` "refuses calls outside its grant and passes granted ones"; `broker.test` (commands, the folder, the network, the raw port) |
| The grant is visible and deny-by-default | `sandbox.e2e` (the grant panel); `broker.test` "the grant is empty by default" |

`sandbox.e2e` "cannot install a fragment or read a secret" shows the trust rules of ADR `2026-11-19-code-kinds-and-trust` beyond the criterion. What the sandbox does not do yet is under "Not covered yet" below; none of it is part of the criterion.

## Internals

### Layout

```
src/main.ts            the shell: the kernel and its core fragments, the broker, the sandbox's iframe, the page (plain DOM)
src/broker.ts          the broker of one sandbox: its grant, its capability, the port's requests (system code)
src/broker-client.ts   the sandbox's side of the port (no authority)
src/protocol.ts        what crosses the ports
src/origin.ts          a sandbox's random origin
src/frame.ts           the shell's side of the iframe: created, handed its ports, asked to run scripts
src/runtime.ts         the iframe's page: CellB running the script, the BROKER binding
src/proxied-fetch.ts   the sandbox's global fetch, through the broker
fragments/notebook/    the app fragment whose commands a sandbox can be granted
scripts/build.mjs      the build (Vite library builds)
scripts/serve.mjs      `pnpm start`
tests/                 the broker and origin tests, and the browser tests
```

### The iframe and its runtime

`openSandboxFrame` creates the iframe on the sandbox's origin, `src` `<origin>/sandbox/index.html#parent=<shell origin>`, with `sandbox="allow-scripts allow-same-origin"`: its own origin keeps its own storage, and it gets no popups, top navigation, forms or modals. `allow-same-origin` grants nothing of the shell's, since the origins differ. The runtime page tells its parent it listens (`statewalker.sandbox/ready`, to the shell's origin from the hash). The shell then sends it two ports (`statewalker.sandbox/connect`, to the sandbox's origin only): the broker's and the runs'. The runtime accepts that message only from its parent's window and origin.

`sandbox/index.html` carries a Content-Security-Policy (`default-src 'none'; script-src 'self' blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'`) as a `<meta>`, so any static host serves it with the page. The page reaches no network of its own: its ports are its only way out.

Each run imports the script as a module from a `blob:` URL and runs it with CellB's `createProjectRuntime`, as a Worker in a project of its own (no Durable Object storage). Its one binding, `BROKER`, is a service binding to a second project in the same realm, whose `WorkerEntrypoint` turns each JS RPC method (`call`, `listFiles`, `readFile`, `writeFile`) into a broker request. The global `fetch` is replaced with one that sends the request to the broker. The runtime holds no authority: the script shares its realm and can reach the ports (the browser test does), so every check is the broker's.

### The broker

`createSandboxBroker({ id, security, bus, files, fetch? })` is system code in the shell. The sandbox's principal is `{ kind: "sandbox", id }`, `id` the random id of its origin. Requests are `{ id, op, … }`, answered `{ id, value }` or `{ id, error: { code, message } }`:

- `call` `{ command, input }`: refused at once for a system fragment's command, else `bus.call(command, input, { caller: { capability } })`. system.security checks the capability, which names exactly the granted commands (`tools.use:<command>`), and then the user's policy. The page's policy allows reads and writes and blocks admin commands.
- `files.list`, `files.read`, `files.write` `{ path[, text] }`: inside the granted folder, its root the sandbox's `/`. Any `.` or `..` segment is refused, with either slash; no folder, no files.
- `fetch` `{ url, method?, headers?, body? }`: only to a granted origin, sent with `credentials: "omit"` and `redirect: "error"`; the answer is `{ status, statusText, headers, body }`.
- Anything else is `unknown-operation`.

`setGrant(grant)` checks the whole grant first and keeps the old one if any part is refused (`SandboxGrantError`). It refuses a system fragment's command, a command id not `<fragment-id>/<command-id>`, a folder that is not an absolute path, and a network entry that is not an http(s) origin. Then it issues a new capability, revokes the old one and publishes the grant (`observe`), which the page shows. `close()` revokes the capability and refuses every request after.

### Not covered yet

- **Folder and network grants are the broker's own.** system.security's permissions are commands only (`tools.use:<fragment-id>/<command-id>`), so these two parts of the grant are checked by the broker and are not Biscuit facts. Carrying them in the capability, with the harness's resource rules, comes with system.security's resource permissions.
- **The grant is in memory.** It starts empty on every load, and the page has one sandbox. Several sandboxes, each kept with its grant in the profile, come with system code that manages them.
- **A sandbox can still navigate its own frame.** CSP does not limit navigation, so code in the sandbox can leak what its grant gave it by loading another URL in its frame (top navigation and popups are blocked). The broker limits what it can learn, not what it can say.
- **Granting the shell's own origin** gives the sandbox the shell's same-origin reads (without credentials) through the proxy.
- **No CPU or memory limits.** A runaway script stalls its own iframe; the shell can close it. Workers or server-side sandboxes (Dynamic Workers, processes) come later (ADR `2026-11-19`).
- **Ask needs an approvals view.** The page's policy has no Ask verdicts; a sandbox's call that asks would be refused, since system.security runs unattended here.

## License

MIT. See [LICENSE](../../LICENSE).
