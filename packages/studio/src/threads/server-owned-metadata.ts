// Which metadata keys the server owns. One predicate, used wherever run start metadata is shown and wherever a metadata
// filter is read, so a filter cannot be used to probe a value the server keeps for itself.

/** Top-level keys of a run's start metadata that Studio and core own (exact names). */
export const SERVER_OWNED_RUN_METADATA: ReadonlySet<string> = new Set(["workflowApprovals", "workflowResumes", "workflowRunClaim", "threadState"]);

/**
 * Whether a metadata key is server-owned: it starts with `studio`, starts with `omega:` (the `omega:stamped` list of the
 * keys an authorization decision stamped, threads/thread-stamp.ts THREAD_STAMPED_KEY; the serve front's stamp and scope
 * may not carry a key with this prefix, thread-stamp.ts trustedRecord) or is one of SERVER_OWNED_RUN_METADATA.
 */
export function isServerOwnedMetadataKey(key: string): boolean {
  return key.startsWith("studio") || key.startsWith("omega:") || SERVER_OWNED_RUN_METADATA.has(key);
}

/** Whether a caller's metadata filter names a server-owned key at any top-level position: such a filter matches nothing. */
export function filterNamesServerOwnedKey(filter: Readonly<Record<string, unknown>> | undefined): boolean {
  return filter !== undefined && Object.keys(filter).some(isServerOwnedMetadataKey);
}
