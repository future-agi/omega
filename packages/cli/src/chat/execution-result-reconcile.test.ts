import type { ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  executionResultReconciliationGate,
  executionResultReconciliationInstruction,
  executionResultReconciliationReceipt,
  executionResultReconciliationUnresolvedReceipt,
} from "./execution-result-reconcile.js";

function result(over: Partial<ToolResult> = {}): ToolResult {
  return {
    id: "tool-1",
    name: "terminal_exec",
    ok: true,
    content: "FINAL_NUMERICAL_VALUE= 0",
    ...over,
  };
}

describe("executionResultReconciliationGate", () => {
  it("detects a numerical final-answer contradiction in a nested executor receipt", () => {
    expect(executionResultReconciliationGate({
      draft: "Evidence summary.\n\nFINAL ANSWER: 3",
      toolResults: [result({ content: { stdout: "rows=81\nFINAL_NUMERICAL_VALUE= 0\n", exitCode: 0 } })],
    })).toEqual({ mismatch: true, observed: "0", draft: "3" });
  });

  it("normalizes equivalent numeric spellings instead of opening an audit", () => {
    expect(executionResultReconciliationGate({
      draft: "FINAL ANSWER: +0.0",
      toolResults: [result({ content: "FINAL_RESULT=0" })],
    })).toEqual({ mismatch: false });
  });

  it("uses the latest successful result carrying one unambiguous marker", () => {
    expect(executionResultReconciliationGate({
      draft: "FINAL ANSWER: 3",
      toolResults: [
        result({ id: "old", content: "FINAL=9" }),
        result({ id: "new", content: "FINAL_VALUE=0" }),
        result({ id: "later-list", content: "workspace files listed" }),
      ],
    })).toEqual({ mismatch: true, observed: "0", draft: "3" });
  });

  it("ignores failed execution, unresolved values, missing draft markers, and conflicting markers", () => {
    expect(executionResultReconciliationGate({
      draft: "FINAL ANSWER: 3",
      toolResults: [result({ ok: false })],
    }).mismatch).toBe(false);
    expect(executionResultReconciliationGate({
      draft: "FINAL ANSWER: unavailable",
      toolResults: [result({ content: "FINAL_NUMERICAL_VALUE=UNRESOLVED" })],
    }).mismatch).toBe(false);
    expect(executionResultReconciliationGate({
      draft: "The answer is 3.",
      toolResults: [result()],
    }).mismatch).toBe(false);
    expect(executionResultReconciliationGate({
      draft: "FINAL ANSWER: 3",
      toolResults: [result({ content: "FINAL=0\nFINAL=2" })],
    }).mismatch).toBe(false);
  });

  it("does not accept a final-looking value from a non-executor tool", () => {
    expect(executionResultReconciliationGate({
      draft: "FINAL ANSWER: 3",
      toolResults: [result({ name: "web_fetch", content: "FINAL=0" })],
    }).mismatch).toBe(false);
  });
});

describe("execution-result reconciliation copy", () => {
  it("is tools-off, bounded, and explicitly refuses to treat executor output as an oracle", () => {
    const instruction = executionResultReconciliationInstruction({ mismatch: true, observed: "0", draft: "3" });
    expect(instruction).toContain("[execution result reconciliation]");
    expect(instruction).toContain("Do NOT call tools");
    expect(instruction).toContain("not an oracle");
    expect(instruction).toContain("wrong inputs, granularity, unit, or operation");
    expect(instruction).toContain("<executor-marker-json>\"0\"</executor-marker-json>");
    expect(executionResultReconciliationReceipt()).toContain("one tools-off contract check");
    expect(executionResultReconciliationUnresolvedReceipt()).toContain("not auto-promoted");
  });
});
