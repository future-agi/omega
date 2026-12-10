// The "option off" byte check scrubs only timestamp and id fields, by name, from an explicit list.
import { describe, expect, it } from "vitest";
import { SCRUB_FIELDS, SEMANTIC_FIELDS, scrubFields } from "./completion-audit-scrub.fixture.js";

const NAME_RULE = /(At|AtMs|Ms|Id|Ids)$|^(id|runId|traceId|fingerprint)$/;
const REQUIRED_SEMANTIC = [
  "actions", "toolCalls", "toolName", "toolsUsed", "arguments", "args", "toolResults", "result", "messages", "content",
  "output", "status", "counters", "completionAudit", "completionAuditEvaluations", "auditTriggered", "auditPendingAtEnd",
  "oneActionDeferrals", "verificationVerdict", "stopReason",
];

/** A run-shaped value: volatile ids and times around fields that carry meaning. */
function run(overrides: { arguments?: string; result?: string; content?: string; actions?: string[]; runId?: string; at?: string } = {}) {
  return {
    id: overrides.runId ?? "run_1", runId: overrides.runId ?? "run_1", traceId: `trace_${overrides.runId ?? "1"}`,
    generatedAt: overrides.at ?? "2026-11-21T10:00:00.000Z", capturedAt: overrides.at ?? "2026-11-21T10:00:00.000Z",
    fingerprint: `digest-${overrides.runId ?? "1"}`,
    status: "completed", stopReason: undefined, content: overrides.content ?? "Done.",
    actions: overrides.actions ?? ["cancel_order"],
    toolCalls: [{ id: `call-${overrides.runId ?? "1"}`, name: "cancel_order", arguments: { orderId: overrides.arguments ?? "A-1" } }],
    toolResults: [{ ok: true, result: overrides.result ?? "cancelled" }],
    messages: [{ role: "assistant", content: overrides.content ?? "Done." }],
    completionAudit: { completionAuditEvaluations: 1, auditTriggered: 0, auditPendingAtEnd: 0, oneActionDeferrals: 0 },
  };
}

describe("completion audit off-check scrub list", () => {
  it("S1: the scrub list and the semantic list do not intersect, and every scrub entry is a timestamp or id name", () => {
    expect(Object.isFrozen(SCRUB_FIELDS)).toBe(true);
    expect(Object.isFrozen(SEMANTIC_FIELDS)).toBe(true);
    expect(SCRUB_FIELDS.length).toBeGreaterThan(0);
    for (const name of REQUIRED_SEMANTIC) expect(SEMANTIC_FIELDS).toContain(name);
    const semantic = new Set(SEMANTIC_FIELDS);
    expect(SCRUB_FIELDS.filter((name) => semantic.has(name))).toEqual([]);
    expect(SCRUB_FIELDS.filter((name) => !NAME_RULE.test(name))).toEqual([]);
  });

  it("S2: runs that differ only in a semantic field compare unequal after scrubbing", () => {
    const base = scrubFields(run(), SCRUB_FIELDS);
    expect(base).not.toBe("");
    expect(scrubFields(run({ arguments: "A-2" }), SCRUB_FIELDS)).not.toBe(base);
    expect(scrubFields(run({ result: "refused" }), SCRUB_FIELDS)).not.toBe(base);
    expect(scrubFields(run({ content: "Cancelled it." }), SCRUB_FIELDS)).not.toBe(base);
    expect(scrubFields(run({ actions: ["cancel_order", "refund_order"] }), SCRUB_FIELDS)).not.toBe(base);
  });

  it("S3: a scrub list that names a semantic field is refused", () => {
    expect(() => scrubFields(run(), [...SCRUB_FIELDS, "result"])).toThrow(/result/);
    expect(() => scrubFields(run(), ["args"])).toThrow(/args/);
    expect(() => scrubFields(run(), ["output"])).toThrow(/output/);
    expect(() => scrubFields(run(), ["content", "runId"])).toThrow(/content/);
  });

  it("S4: runs that differ only in scrubbed timestamps and ids compare equal", () => {
    expect(scrubFields(run({ runId: "a", at: "2026-11-21T10:00:00.000Z" }), SCRUB_FIELDS))
      .toBe(scrubFields(run({ runId: "b", at: "2026-11-22T11:11:11.111Z" }), SCRUB_FIELDS));
  });
});
