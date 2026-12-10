// What a caller without `assistants:read` receives where a preset travels (omega serve): { id, entryId, name } and nothing
// else, so no versions, no active version, no configuration. One concern: telling those apart from a whole preset by the
// fields the page needs, reading own properties only, so the rest of the page never meets a preset it cannot draw.

import type { StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";

/** A preset the caller may see by name only. */
export interface HiddenPreset { readonly id: string; readonly name: string }

export function own(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** Whether `value` carries what the page draws a preset from: its versions and an active version among them. */
export function isWholePreset(value: unknown): value is StudioPreset {
  const versions = own(value, "versions");
  return typeof own(value, "id") === "string" && typeof own(value, "name") === "string" && Array.isArray(versions)
    && typeof own(value, "activeVersion") === "number" && typeof own(value, "latestVersion") === "number";
}

/** The catalog with only the presets the page can draw, and the others by id and name. */
export function splitCatalog(catalog: StudioPresetCatalog): { readonly catalog: StudioPresetCatalog; readonly hidden: readonly HiddenPreset[] } {
  const presets: StudioPreset[] = [];
  const hidden: HiddenPreset[] = [];
  for (const item of Array.isArray(catalog.presets) ? catalog.presets as readonly unknown[] : []) {
    if (isWholePreset(item)) presets.push(item);
    else if (typeof own(item, "id") === "string") hidden.push({ id: own(item, "id") as string, name: typeof own(item, "name") === "string" ? own(item, "name") as string : "" });
  }
  return { catalog: hidden.length === 0 && presets.length === catalog.presets.length ? catalog : { ...catalog, presets }, hidden };
}
