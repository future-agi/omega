import { describe, expect, it } from "vitest";
import type { ToolCall, ToolResult } from "@omega/core";
import { createMemberToolIdentityTracker } from "./member-tool-identity.js";
import { elasticMemberToolEventToToolResult } from "../chat/elastic-member-tool-events.js";

const call = (): ToolCall => ({ id: "call_0", name: "probe", arguments: {} });
const result: ToolResult = { id: "call_0", name: "probe", ok: false, content: null, error: "Refused before execution" };
const context = { runId: "runtime-owned-run", turn: 2 };

describe("member tool identity context boundary", () => {
  it("correlates exact planned objects and retains identity for duplicate notifications", () => {
    const tracker = createMemberToolIdentityTracker(); const first = call(), second = call();
    tracker.plan([first, second], context);
    expect(tracker.call(first)).toEqual({ ...context, callIndex: 0, callId: "call_0" });
    expect(tracker.call(second)).toEqual({ ...context, callIndex: 1, callId: "call_0" });
    expect(tracker.result(result, { ...context, call: first })).toBe(tracker.call(first));
    expect(tracker.result(result, { ...context, call: first })).toBe(tracker.call(first));
  });

  it("does not correlate a copied call or another run/turn merely by provider ID", () => {
    const tracker = createMemberToolIdentityTracker(); const planned = call(); tracker.plan([planned], context);
    expect(tracker.result(result, { ...context, call: call() })).toBeUndefined();
    expect(tracker.result(result, { ...context, call: planned, runId: "other-run" })).toBeUndefined();
    expect(tracker.result(result, { ...context, call: planned, turn: 3 })).toBeUndefined();
    expect(tracker.result({ ...result, id: "another-call" }, { ...context, call: planned })).toBeUndefined();
  });

  it("leaves missing context and duplicate object positions unscoped", () => {
    const tracker = createMemberToolIdentityTracker(); const planned = call();
    tracker.plan([planned], { turn: 2 }); expect(tracker.call(planned)).toBeUndefined();
    tracker.plan([planned, planned], context); expect(tracker.call(planned)).toBeUndefined();
    tracker.plan([planned], context); expect(tracker.result(result, undefined)).toBeUndefined();
    tracker.plan([planned], undefined); expect(tracker.call(planned)).toBeUndefined();
    const wrapped = elasticMemberToolEventToToolResult({ unitId: "u0", subtask: "Legacy runtime", result });
    expect(wrapped.id).toBe("elastic-u0-call_0");
    expect(wrapped.metadata?.elasticMember).toMatchObject({ identityScope: "unscoped" });
    expect(wrapped.metadata?.elasticMember).not.toHaveProperty("identity");
  });

  it("rejects malformed coordinates and drops previous-plan bindings", () => {
    const tracker = createMemberToolIdentityTracker(); const first = call(), second = call();
    for (const invalid of [{ runId: "", turn: 2 }, { runId: "runtime", turn: -1 }, { runId: "runtime", turn: 0.5 }]) {
      tracker.plan([first], invalid); expect(tracker.call(first)).toBeUndefined();
    }
    tracker.plan([first], context); tracker.plan([second], { ...context, turn: 3 });
    expect(tracker.result(result, { ...context, call: first })).toBeUndefined();
  });
});
