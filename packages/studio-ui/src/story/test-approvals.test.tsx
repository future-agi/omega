// In a test's run a tool call that asked first was approved by the tests, not a person: the story says so on a quiet
// line before the step that called it (text, never a control, never the reviewer's id). A person's approval has its own
// wait row, so it gets no such line here.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioNodeCall, StudioToolCallApproval } from "@omega/studio-protocol/client";
import { testApprovalsOf } from "./call-meta.js";
import { TestApprovals } from "./StepsGroup.js";

const TESTS: StudioToolCallApproval = { reviewerId: "studio-tests", reason: "In tests, every tool call that asks first is approved." };

const toolCall = (callId: string, toolName: string, approval?: StudioToolCallApproval): StudioNodeCall => ({
  kind: "tool", seq: 2, at: "2026-10-22T12:00:00.000Z",
  call: { callId, toolName, source: "model", tag: "destructive", status: "succeeded", startedAt: null, durationMs: 4, progress: [], error: null,
    arguments: { orderId: "A-1001" }, ...(approval === undefined ? {} : { approval }) }
});
const modelCall: StudioNodeCall = {
  kind: "model", seq: 1, at: "2026-10-22T12:00:00.000Z",
  call: { callId: "m1", model: "openrouter:google/gemini-3.5-flash", turn: 0, startedAt: null, durationMs: 5, usage: null, costUsd: null, toolCalls: [], content: null }
};

describe("the story's line for a tool call the tests approved", () => {
  it("picks only the calls the tests approved (not a person's, not one that never asked)", () => {
    const calls = [modelCall, toolCall("c1", "issue_refund", TESTS), toolCall("c2", "lookup_order"), toolCall("c3", "issue_refund", { reviewerId: "local", reason: null })];
    expect(testApprovalsOf(calls).map((call) => call.callId)).toEqual(["c1"]);
    expect(testApprovalsOf(undefined)).toEqual([]);
  });

  it("reads 'Approved by the tests · issue_refund' with its reason on hover, as text with no button and no id", () => {
    const html = renderToStaticMarkup(<ol><TestApprovals nodeId="draft" calls={[modelCall, toolCall("call_9", "issue_refund", TESTS)]} /></ol>);
    expect(html).toContain('data-testid="step-approval"');
    expect(html).toContain('data-step-node="draft"');
    expect(html).toContain('<span class="step-title">Approved by the tests</span><span class="step-meta">issue_refund</span>');
    expect(html).toContain('title="In tests, every tool call that asks first is approved."');
    expect(html).not.toContain("<button");
    expect(html).not.toContain("studio-tests");
    expect(html).not.toContain("call_9");
    expect(renderToStaticMarkup(<ol><TestApprovals nodeId="draft" calls={[toolCall("c2", "lookup_order")]} /></ol>)).toBe("<ol></ol>");
  });
});
