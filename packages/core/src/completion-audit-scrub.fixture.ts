// Test helper for the completion-audit "option off" byte check: which fields may differ between two runs.

/** Fields whose values legitimately differ between two runs of the same script. Timestamps and ids only. */
export const SCRUB_FIELDS: readonly string[] = Object.freeze([
  "generatedAt", // context pack and context version creation time
  "capturedAt", // context record capture time
  "runId", // run id minted per run
  "traceId", // trace id minted per run
  "id", // run id, context record id and tool-call ids, all minted per run
  "fingerprint", // digest over the run's ids and times
]);

/** Fields that carry meaning: a difference in any of them is a behaviour change, never noise. */
export const SEMANTIC_FIELDS: readonly string[] = Object.freeze([
  // What the agent did
  "action", "actions", "toolCall", "toolCalls", "toolName", "toolNames", "toolsUsed", "toolFailures", "arguments", "args", "input",
  "toolResults", "result", "results", "ok", "error", "errors", "artifacts", "handoff",
  // What it said
  "messages", "message", "content", "output", "finalAnswer", "role", "outputTruncation",
  // How it ended
  "status", "stopReason", "verificationVerdict", "turns", "taskId", "agentId", "sessionId",
  // Counters and the audit block
  "counters", "completionAudit", "completionAuditEvaluations", "auditTriggered", "auditPendingAtEnd", "oneActionDeferrals", "usage",
  // Other result fields
  "learningItems", "memoriesWritten", "memoriesMasked", "memoriesRecalled", "contextRot", "reliabilitySignals", "modelSelection",
  "metadataKeys", "query", "blocks", "entries", "refs", "tokenBudget", "totalEstimatedTokens", "omitted",
]);

const PLACEHOLDER = "<scrubbed>";

function blank(value: unknown, names: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => blank(item, names));
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) out[key] = names.has(key) ? PLACEHOLDER : blank(entry, names);
  return out;
}

/** Serialises `value` with the value of every field in `fields` replaced by a placeholder, at any depth.
 * `fields` is explicit; it throws if any entry is a semantic field, so a scrub list cannot hide a behaviour change.
 */
export function scrubFields(value: unknown, fields: readonly string[]): string {
  const semantic = new Set(SEMANTIC_FIELDS);
  for (const name of fields) {
    if (semantic.has(name)) throw new TypeError(`Cannot scrub "${name}": it carries meaning.`);
  }
  return JSON.stringify(blank(value, new Set(fields)));
}
