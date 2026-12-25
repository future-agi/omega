import type { RealtimeStatusToolInput } from "./types.js";

export function isRealtimeStatusToolInput(value: unknown): value is RealtimeStatusToolInput {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function realtimeStatusToolCommandArgs(input: RealtimeStatusToolInput): readonly string[] {
  const sessionId = stringInput(input.sessionId, 160);
  const serverUrl = stringInput(input.serverUrl, 1000);
  return [
    ...(sessionId !== undefined ? [sessionId] : []),
    ...(serverUrl !== undefined ? ["--server", serverUrl] : []),
  ];
}

function stringInput(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? textStart(trimmed, max) : undefined;
}
import { textStart } from "../../society/text-start.js";
