import type { JsonObject } from "@omega/core";

export interface TaskTreeFailureActionStep {
  readonly result: JsonObject;
}

export function failedStepNestedNextActions(
  steps: readonly TaskTreeFailureActionStep[],
): readonly string[] {
  const failed = [...steps].reverse().find((step) => step.result.ok === false);
  if (failed === undefined) {
    return [];
  }
  return uniqueStrings([
    ...nextActionsFrom(failed.result),
    ...nextActionsFrom(jsonObjectField(failed.result, "result")),
  ]);
}

function nextActionsFrom(value: JsonObject | undefined): readonly string[] {
  const raw = value?.nextActions;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function jsonObjectField(value: JsonObject | undefined, key: string): JsonObject | undefined {
  const raw = value?.[key];
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? raw as JsonObject
    : undefined;
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}
