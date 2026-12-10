import type { StudioMemoryRecord } from "@omega/studio-protocol/client";

export function filterMemories(records: readonly StudioMemoryRecord[], query = "", scope = ""): readonly StudioMemoryRecord[] {
  const needle = query.trim().toLowerCase();
  return records.filter((record) => (scope === "" || record.scope === scope) &&
    (record.content.toLowerCase().includes(needle) || record.tags.some((tag) => tag.toLowerCase().includes(needle))));
}

export function memoryScopes(records: readonly StudioMemoryRecord[]): readonly StudioMemoryRecord["scope"][] {
  return [...new Set(records.map((record) => record.scope))].sort();
}
