/**
 * Local normalization/validation helpers (mirror the harness-os-contracts.ts
 * normalization idiom) shared by the society event, receipt, and scheduler modules.
 *
 * Internal to the society module: these names are imported directly by the sibling
 * modules and are intentionally NOT re-exported from the module barrel.
 *
 * @module harness-os/society/helpers
 */

import { createAgentProcessRef, type AgentProcessRef, type AgentProcessRefInput } from "../../harness-os-contracts.js";
import type { SocietyWorkItem, SocietyWorkItemInput } from "./assignments.js";
import { SocietySchedulerError } from "./errors.js";

export function normalizeRefList(refs: readonly AgentProcessRefInput[] | undefined): readonly AgentProcessRef[] | undefined {
  if (refs === undefined || refs.length === 0) {
    return undefined;
  }
  return refs.map((ref) => createAgentProcessRef(ref));
}

export function normalizeWorkItem(input: SocietyWorkItemInput): SocietyWorkItem {
  requireText(input?.id, "workItem.id");
  requireText(input?.description, "workItem.description");
  return cleanObject({
    id: input.id.trim(),
    description: input.description.trim(),
    metadata: input.metadata,
  }) as SocietyWorkItem;
}

export function normalizeCapacity(value: number | undefined): number {
  if (value === undefined) {
    return 1;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new SocietySchedulerError("INVALID_ARGUMENT", "SocietyRosterMember capacity must be a positive integer.", {
      capacity: value,
    });
  }
  return value;
}

export function normalizeCount(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new SocietySchedulerError("INVALID_ARGUMENT", `${field} count must be a non-negative integer.`, {
      field,
      value,
    });
  }
  return value;
}

/** Throw a typed MISSING_FIELD error when `value` is blank; otherwise no-op. */
export function requireText(value: string | undefined, field: string): void {
  if ((value?.trim() ?? "").length === 0) {
    throw new SocietySchedulerError("MISSING_FIELD", `${field} is required.`, { field });
  }
}

export function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text && text.length > 0 ? text : undefined;
}

export function uniqueStrings(values: readonly string[] | undefined): readonly string[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  const output = Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
  return output.length > 0 ? output : undefined;
}

export function uniqueRequiredStrings(values: readonly string[]): readonly string[] {
  return Array.from(new Set((values ?? []).map((value) => value.trim()).filter(Boolean)));
}

export function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
