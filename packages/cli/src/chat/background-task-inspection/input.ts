import type { JsonObject } from "@omega/core";
import type { BackgroundTaskInspectionRequest } from "./types.js";

export function parseBackgroundTaskInspectionInput(input: JsonObject): BackgroundTaskInspectionRequest {
  const id = typeof input.id === "string" && input.id.trim().length > 0
    ? textStart(input.id.trim(), 120)
    : undefined;
  const waitMs = boundedWaitMs(input.waitMs);
  return {
    ...(id !== undefined ? { id } : {}),
    waitMs,
  };
}

export function boundedWaitMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(Math.trunc(value), 2_000));
}
import { textStart } from "../../society/text-start.js";
