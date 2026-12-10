// Dataset scope under omega serve: one concern. A dataset is stored under (stamp key, name): the same name in two scopes
// is two datasets, so a scoped caller can never learn that a name exists elsewhere. The stamp key is the canonical
// serialization of a stamp (own keys sorted); a caller with no scope, or an empty one, has the unstamped key `{}`.
// Folders and files are named from a fixed-length hash of the key, never from the key itself, so no scope or tenant
// text reaches a path.

import { createHash } from "node:crypto";

/** A caller's scope, or the stamp a creating write records. */
export type StudioDatasetScope = Readonly<Record<string, string>> | undefined;

/** The key of datasets nobody stamped: written without handlers, by an unscoped caller, or before scoping. */
export const UNSTAMPED_DATASET_KEY = "{}";

/** The canonical serialization of a stamp or scope: own entries in sorted key order; none is the unstamped key. */
export function datasetStampKey(stamp: StudioDatasetScope): string {
  if (stamp === undefined) return UNSTAMPED_DATASET_KEY;
  const entries = Object.entries(stamp).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // Built from primitives only, so a toJSON on Object.prototype cannot rewrite a key.
  return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(",")}}`;
}

/** The key a caller's scope resolves to: a missing or empty scope is the unstamped key. */
export const datasetScopeKey = (scope: StudioDatasetScope): string => datasetStampKey(scope === undefined || Object.keys(scope).length === 0 ? undefined : scope);

/** Characters of the key hash in a folder name (sha256 hex, truncated). */
export const DATASET_KEY_HASH_LENGTH = 32;

/** The folder segment of a key: a fixed-length hex hash. */
export function datasetKeySegment(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, DATASET_KEY_HASH_LENGTH);
}
