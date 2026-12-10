/**
 * Shared, concern-neutral helpers used across the process kernel's components: trimmed-text and
 * string-set normalization, required/non-negative validation, and undefined-key stripping. Kept in
 * one place so lifecycle, events, budget, snapshot, and the kernel share a single definition.
 */

import { AgentProcessError, type AgentProcessErrorCode } from "./errors.js";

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

export function requiredText(value: string | undefined, field: string, code: AgentProcessErrorCode): string {
  const text = value?.trim() ?? "";
  if (text.length === 0) {
    throw new AgentProcessError(code, `${field} is required.`, { field });
  }
  return text;
}

export function validateNonNegative(value: number | undefined, field: string, code: AgentProcessErrorCode): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new AgentProcessError(code, `${field} must be a non-negative finite number (got ${String(value)}).`, {
      field,
      value: Number.isFinite(value) ? value : String(value)
    });
  }
  return value;
}

export function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
