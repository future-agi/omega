// Test helpers for the write guard: the option-off byte check, and the guard applied to one call. Not shipped: the build
// excludes *.fixture.ts.

import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext, ToolResult } from "@omega/core";
import type { WriteGuard } from "./write-guard.js";

/**
 * Fields masked before comparing two runs. Timestamps and ids only:
 * startedAtMs and endedAtMs are wall-clock times, id is a per-run or per-item identifier, agentId, sessionId and
 * traceId and runId are per-run identifiers, fingerprint is the hash of a context version that embeds the run id
 * (so it changes with every run id and with nothing else). Everything else in a result is compared as it is.
 */
export const SCRUB_FIELDS: readonly string[] = Object.freeze(["startedAtMs", "endedAtMs", "id", "agentId", "sessionId", "traceId", "runId", "fingerprint"]);

/** Fields that carry meaning. A scrub list must not contain one of them. */
export const SEMANTIC_FIELDS: readonly string[] = Object.freeze([
  "output", "status", "toolCalls", "toolsUsed", "toolFailures", "turns", "messages", "role", "name", "arguments",
  "args", "result", "results", "error", "artifacts", "writeGuard", "events", "writeGuardEvaluations",
  "provenanceRefusals", "confirmRefusals", "repeatedReadBreaks", "verificationVerdict", "stopReason",
  "surfaceParityAttestation", "executionCompositionAttestation", "taskId", "toolCallId", "toolName", "content", "toolResults",
  "learningItems", "memoriesWritten", "metadata"
]);

/** Replace the value of every scrubbed field, at any depth, with one constant mask. */
export function scrubProjection(value: unknown, scrubFields: readonly string[]): unknown {
  const semantic = scrubFields.filter((field) => SEMANTIC_FIELDS.includes(field));
  if (semantic.length > 0) throw new Error(`scrub list names semantic fields: ${semantic.join(", ")}`);
  const fields = new Set(scrubFields);
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([key, entry]) => [key, fields.has(key) ? "<scrubbed>" : visit(entry)]));
    }
    return node;
  };
  return visit(value);
}

/**
 * The guard as core applies it to one call, for unit tests: `wrapToolExecution` of the guard's middleware around a `next` that
 * runs the tool as core's registry does (`tool.execute(input, context)`, a throw becoming a failed result). `execute` of a
 * returned entry resolves with the result's content, or rejects with an Error whose message is the failed result's error.
 */
export function callsThroughGuard(guard: WriteGuard, tools: readonly ToolDefinition[], agentId = "agent"): (name: string) => { execute(input: JsonObject, context?: ToolExecutionContext): Promise<JsonValue> } {
  const middleware = guard.middleware(agentId, tools);
  let calls = 0;
  return (name) => ({
    async execute(input, context = {} as ToolExecutionContext) {
      const tool = tools.find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`no tool ${name}`);
      const id = `call-${calls += 1}`;
      const result: ToolResult = await middleware.wrapToolExecution!({ id, name, arguments: input }, async () => {
        try { return { id, name, ok: true, content: await tool.execute(input, context) }; }
        catch (error) { return { id, name, ok: false, content: null, error: error instanceof Error ? error.message : String(error) }; }
      }, { agent: { id: agentId } } as never);
      if (!result.ok) throw new Error(result.error);
      return result.content;
    }
  });
}
