import type { JsonValue } from "@omega/core";

/** Host execution metadata is authoritative; useful partial prose is not completion. */
export function societyNodeResultCompleted(result: JsonValue | undefined): boolean {
  return result !== null && typeof result === "object" && !Array.isArray(result)
    && result.deliverable === true && result.ok !== false
    && typeof result.text === "string" && result.text.trim().length > 0;
}
