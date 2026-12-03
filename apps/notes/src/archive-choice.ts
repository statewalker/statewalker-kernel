// Which archive a boot installs again for a fragment the profile records (statewalker/statewalker-root#262).
import type { FragmentRecord } from "@statewalker/kernel.core";

/**
 * Whether to install again the archive the profile keeps for a recorded fragment, rather than the
 * one the catalog serves: only when an upgrade or a rollback left it, that is when the record holds
 * an upgrade (kept while it can be rolled back) or a version the catalog offers as an upgrade. A
 * recorded version the catalog serves, or one the app's update replaced, takes the catalog's.
 */
export function reinstallFromProfile(
  record: FragmentRecord | undefined,
  servedVersion: unknown,
  upgradesOffered: readonly string[],
): boolean {
  if (!record || record.version === servedVersion) return false;
  return record.upgrade !== undefined || upgradesOffered.includes(record.version);
}
