import type { WorkingMemoryPolicy } from "@omega/memory";
import type { JsonObject, MemoryPolicy } from "./types.js";

/** Read only declared data. A getter is not consent to edit (or an absent restriction). */
export function blockField<T>(object: object, key: string): T | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, "value")) throw new TypeError("Expected a data property.");
  return descriptor.value as T;
}

export function parseWorkingMemory(value: unknown): WorkingMemoryPolicy | false {
  if (value === false) return false;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid working memory policy.");
  const scope = blockField(value, "scope");
  const template = blockField<string>(value, "template");
  const schema = blockField<JsonObject>(value, "schema");
  if ((scope !== "user" && scope !== "session") || (template !== undefined && typeof template !== "string") ||
    (schema !== undefined && (schema === null || typeof schema !== "object" || Array.isArray(schema) || template !== undefined)) ||
    Object.keys(value).some((key) => !["scope", "template", "schema"].includes(key))) throw new TypeError("Invalid working memory policy.");
  return schema !== undefined ? { scope, schema } : template !== undefined ? { scope, template } : { scope };
}

export function blockMemoryEnabled(memory: MemoryPolicy | undefined): memory is MemoryPolicy {
  const scopes = memory && blockField(memory, "scopes");
  return !!memory && blockField(memory, "enabled") === true && Array.isArray(scopes) && scopes.length > 0;
}

/**
 * Shared-block editors need the explicit `sharedBlockEditors: true` opt-in, and `workingMemory: false`
 * removes them. Inherited entries and getters do not opt in.
 */
export function sharedBlockEditorsEnabled(memory: MemoryPolicy | undefined): memory is MemoryPolicy {
  try {
    return blockMemoryEnabled(memory) && blockField(memory, "sharedBlockEditors") === true
      && blockField(memory, "workingMemory") !== false;
  } catch {
    return false;
  }
}

/** Operator opt-in to edit a block with no owner (pinned for every user of its workspace, or of the agent). */
export function unboundBlockEditsEnabled(memory: MemoryPolicy): boolean {
  try { return blockField(memory, "unboundBlockEdits") === true; } catch { return false; }
}

/** Resolve the run's working-memory mode without accepting inherited settings or running accessors. */
export function effectiveWorkingMemory(memory: MemoryPolicy | undefined): WorkingMemoryPolicy | undefined {
  try {
    if (!blockMemoryEnabled(memory)) return undefined;
    const value = blockField(memory, "workingMemory");
    const policy = value === undefined ? { scope: "session" } as const : parseWorkingMemory(value);
    if (!policy) return undefined;
    // Only own data entries grant access; inherited entries and getters are not declarations.
    const scopes = memory.scopes;
    for (let i = 0; i < scopes.length; i++) {
      if (blockField(scopes, String(i)) === policy.scope) return policy;
    }
    return undefined;
  } catch {
    // A malformed declaration is not a request for the default. Schema validation reports it.
    return undefined;
  }
}
