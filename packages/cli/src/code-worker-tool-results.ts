import type { JsonObject, JsonValue, ToolResult } from "@omega/core";

export function summarizeCodeWorkerToolResult(result: ToolResult): JsonObject {
  const terminalExec = terminalExecSummaryFromToolResult(result);
  return cleanJsonObject({
    id: result.id,
    name: result.name,
    ok: result.ok,
    error: result.error,
    contentPreview: preview(JSON.stringify(result.content), 1200),
    ...(terminalExec !== undefined ? { terminalExec } : {}),
    artifacts: result.artifacts,
    metadata: result.metadata
  });
}

function terminalExecSummaryFromToolResult(result: ToolResult): JsonObject | undefined {
  if (result.name !== "terminal.exec" || !isJsonObject(result.content)) {
    return undefined;
  }
  return cleanJsonObject({
    commandSha256: stringFieldFromJson(result.content, "commandSha256"),
    commandPreview: stringFieldFromJson(result.content, "commandPreview"),
    cwd: stringFieldFromJson(result.content, "cwd"),
    exitCode: numberFieldFromJson(result.content, "exitCode"),
    timedOut: booleanFieldFromJson(result.content, "timedOut")
  });
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringFieldFromJson(value: JsonObject, key: string): string | undefined {
  const raw = value[key];
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

function numberFieldFromJson(value: JsonObject, key: string): number | undefined {
  const raw = value[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function booleanFieldFromJson(value: JsonObject, key: string): boolean | undefined {
  const raw = value[key];
  return typeof raw === "boolean" ? raw : undefined;
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
