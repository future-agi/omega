// Find why a society failed: each member that failed sent the coordinator a message that starts with
// worker-error:<subtask>:<member>:, followed by the error.
import type { SocietyRunResult } from "@omega/core";

export function workerErrors(result: SocietyRunResult): string[] {
  const errors = result.trace.events
    .map((event) => (event as { message?: { content?: unknown } }).message?.content)
    .filter((text): text is string => typeof text === "string" && text.startsWith("worker-error:"));
  return [...new Set(errors)];
}
