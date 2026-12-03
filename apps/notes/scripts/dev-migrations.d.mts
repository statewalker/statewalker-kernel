/** The migration keys each launch's runtime applies; undefined: all of them. */
export const RUNTIME_MIGRATIONS: { wrangler: undefined; celld: string[] };

/** Each migration using a key `allowed` lacks, as `<tag> (<key>, …)`. */
export function unsupportedMigrations(
  migrations: readonly Record<string, unknown>[],
  allowed: readonly string[] | undefined,
): string[];

/** The id workerd gives `idFromName(name)` in the namespace `uniqueKey`, in hex. */
export function workerdObjectId(uniqueKey: string, name: string): string;

/** What applying `migrations` does to wrangler dev's state of one server half. */
export function planWranglerMigrations(options: {
  doDir: string;
  script: string;
  names: readonly string[];
  migrations: readonly Record<string, unknown>[];
}): { refusal: string | undefined; apply(): void };
