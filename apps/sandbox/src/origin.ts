// Where a sandbox's iframe is served: an origin of its own, new for every sandbox, so it shares
// nothing with the shell or with another sandbox (storage, cookies, ServiceWorkers, the DOM).
// On the loopback, a random subdomain of `localhost` (browsers resolve every `*.localhost` to the
// loopback, and the same server answers it). Elsewhere, a template the host configures, `{id}` in
// its host name (`https://{id}.sandbox.example-usercontent.org`, behind a wildcard DNS name and
// certificate); without one, no sandbox opens: the shell's own origin is never a fallback.
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** 64 random bits, as 16 hex digits. */
function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface SandboxLocation {
  /** The sandbox's random id: also its principal's id. */
  readonly id: string;
  /** Its origin, `scheme://host[:port]`, with no trailing slash. */
  readonly origin: string;
}

/** A new sandbox's id and origin, for a shell at `shell`; `template` as above. */
export function sandboxOrigin(shell: URL, template?: string): SandboxLocation {
  const id = randomId();
  if (!template) {
    if (!LOOPBACK.has(shell.hostname))
      throw new Error(
        `no sandbox origin is configured for ${shell.origin}: a sandbox needs an origin of its own (a template with {id} in its host name)`,
      );
    return {
      id,
      origin: `${shell.protocol}//sbx-${id}.localhost${shell.port ? `:${shell.port}` : ""}`,
    };
  }
  let url: URL;
  try {
    url = new URL(template.replaceAll("{id}", id));
  } catch {
    throw new Error(`the sandbox origin template "${template}" is not a URL`);
  }
  if (
    !url.hostname.includes(id) ||
    url.origin === shell.origin ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw new Error(
      `the sandbox origin template "${template}" must be an origin with {id} in its host name`,
    );
  return { id, origin: url.origin };
}
