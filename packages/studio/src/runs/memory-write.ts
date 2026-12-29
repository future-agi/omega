import { createTenantScopedMemoryStore, MEMORY_SUPERSEDES_METADATA_KEY, MemoryTenantScopeError, type MemoryRecord, type MemoryScopeIdentity, type OmegaRuntime } from "@omega/core";
import type { StudioMemoryCreate, StudioMemoryRecord, StudioMemoryUpdate } from "@omega/studio-protocol";
import type { StudioWorkflowFixture } from "../server.js";
import { ownField } from "../own-fields.js";

export type MemoryMutation = { readonly kind: "create"; readonly body: StudioMemoryCreate } |
  { readonly kind: "update"; readonly id: string; readonly body: StudioMemoryUpdate } | { readonly kind: "delete"; readonly id: string };
export type MemoryMutationResult = { readonly record: StudioMemoryRecord } | { readonly deleted: true };
export type MemoryWriter = (mutation: MemoryMutation) => Promise<MemoryMutationResult>;

export function memoryWritableScopes(identity: MemoryScopeIdentity) {
  return ([["session", "sessionId"], ["user", "ownerId"], ["workspace", "workspaceId"], ["agent", "agentId"], ["org", "orgId"]] as const)
    .flatMap(([scope, key]) => Object.hasOwn(identity, key) && typeof identity[key] === "string" && identity[key] !== "" ? [scope] : []);
}

/** Validated writes use the same tenant view and org visibility in either process. */
export function fixtureMemoryWriter(fixture: StudioWorkflowFixture, identity: MemoryScopeIdentity): MemoryWriter | undefined {
  const app = fixture.app as { readonly runtime?: OmegaRuntime; writeMemory?(identity: MemoryScopeIdentity, mutation: MemoryMutation): Promise<MemoryMutationResult> } | undefined;
  const runtime = app === undefined ? fixture.runnerOptions?.runtime : app.runtime;
  if (runtime?.memory === undefined) return app !== undefined && Object.hasOwn(app, "writeMemory") && app.writeMemory !== undefined ? (mutation) => app.writeMemory!(identity, mutation) : undefined;
  const store = createTenantScopedMemoryStore(runtime.memory, identity);
  const orgId = Object.hasOwn(identity, "orgId") ? identity.orgId : undefined;
  // The protocol package is loaded only to refuse: the worker imports this module, and it must not load protocol code at start.
  const refusal = async (code: "not_found" | "invalid_request" | "storage_unavailable", message: string, status: number) =>
    new (await import("@omega/studio-protocol")).StudioProtocolError(code, message, status);
  const missing = () => refusal("not_found", "No memory with this id is available to this run.", 404);
  const invalid = () => refusal("invalid_request", "Provide content (1–10000 characters), up to 20 tags (64 characters each), and a writable scope.", 400);
  return async (mutation) => {
    try {
      let saved: MemoryRecord;
      if (mutation.kind === "create") {
        const scope = Object.hasOwn(mutation.body, "scope") ? mutation.body.scope : "session";
        if (scope === undefined || !memoryWritableScopes(identity).includes(scope)) throw await invalid();
        // Only a record of the scope session names its conversation. Any other is for later conversations too, and one that
        // names a conversation is recalled in that one alone.
        const sessionId = ownField(identity, "sessionId");
        const lasting = Object.fromEntries(Object.entries(identity).filter(([name]) => name !== "sessionId")) as Omit<typeof identity, "sessionId">;
        saved = await store.put({ ...lasting, ...(scope === "session" && sessionId !== undefined ? { sessionId } : {}), scope, content: mutation.body.content.trim(),
          tags: [...(Object.hasOwn(mutation.body, "tags") ? mutation.body.tags ?? [] : [])], importance: 0.5 });
      } else {
        const record = (await store.list()).find((item) => item.id === mutation.id);
        if (record === undefined) throw await missing();
        const scope = Object.hasOwn(record, "scope") ? record.scope : undefined;
        const recordOrgId = Object.hasOwn(record, "orgId") ? record.orgId : undefined;
        if (scope !== "global" && recordOrgId !== undefined && recordOrgId !== orgId) throw await missing();
        if (mutation.kind === "delete") {
          if (!await store.delete(mutation.id)) throw await missing();
          return { deleted: true };
        }
        const metadata = Object.hasOwn(record, "metadata") ? record.metadata : undefined;
        const content = Object.hasOwn(mutation.body, "content") ? mutation.body.content : undefined;
        const tags = Object.hasOwn(mutation.body, "tags") ? mutation.body.tags : undefined;
        saved = await store.put({ ...record, ...(content === undefined ? {} : { content }), ...(tags === undefined ? {} : { tags: [...tags] }),
          metadata: { ...metadata, [MEMORY_SUPERSEDES_METADATA_KEY]: [record.id] } });
      }
      const scope = Object.hasOwn(saved, "scope") ? saved.scope : undefined;
      if (scope === undefined) throw new Error("Memory record has no scope.");
      const savedMetadata = Object.hasOwn(saved, "metadata") ? saved.metadata : undefined;
      return { record: { id: saved.id, scope, content: saved.content, tags: saved.tags, createdAt: saved.createdAt,
        ...(savedMetadata === undefined ? {} : { metadata: savedMetadata }) } };
    } catch (error: unknown) {
      if (error instanceof MemoryTenantScopeError) throw await (mutation.kind === "create" ? invalid() : missing());
      // Only the protocol's own refusals pass: a store's error text may name a host path, SQL text or a record id.
      if (error instanceof (await import("@omega/studio-protocol")).StudioProtocolError) throw error;
      throw await refusal("storage_unavailable", "The memory store could not complete this request.", 503);
    }
  };
}
