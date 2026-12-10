import { describe, expect, it } from "vitest";
import {
  CONTEXT_ROT_KINDS_ALL,
  CONTEXT_ROT_KINDS_V0,
  OMEGA_CONTEXT_ROT_PROTOCOL,
  contextRotHalts,
  createContextRotDetector,
  defaultContextRotDisposition,
  evaluateContextRot,
  findDanglingReference,
  isStructurallyEmpty
} from "./context-rot.js";
import type { ToolDefinition, ToolResult } from "./types.js";

/**
 * Context-rot detection (`omega-context-rot-signal/v0`). These prove the v0 checks fire only on
 * unambiguous rot (a successful-but-empty result, or a declared-output-schema violation), surface a
 * typed signal with the right disposition, and stay silent on healthy results.
 */
describe("context-rot detector", () => {
  const result = (over: Partial<ToolResult>): ToolResult => ({
    id: "call_1",
    name: "lookup",
    ok: true,
    content: { rows: [{ id: 1 }] },
    ...over
  });
  const inspectOne = (detector: ReturnType<typeof createContextRotDetector>, r: ToolResult, tool?: ToolDefinition) =>
    detector.inspect({ toolResult: r, toolCallId: r.id, turn: 2, ...(tool ? { tool } : {}) });

  it("does not flag a healthy, non-empty result", () => {
    const detector = createContextRotDetector();
    expect(inspectOne(detector, result({}))).toBeUndefined();
  });

  it("flags empty_result_consumed for a SUCCESSFUL but structurally empty result", () => {
    const detector = createContextRotDetector();
    for (const empty of [{ content: "" }, { content: [] }, { content: {} }, { content: null }, { content: "   " }]) {
      const signal = inspectOne(detector, result(empty as Partial<ToolResult>));
      expect(signal?.kind).toBe("empty_result_consumed");
      expect(signal?.protocol).toBe(OMEGA_CONTEXT_ROT_PROTOCOL);
      expect(signal?.toolName).toBe("lookup");
      expect(signal?.turn).toBe(2);
    }
  });

  it("does NOT flag an empty result that the tool reported as an ERROR (that's the tool doing its job)", () => {
    const detector = createContextRotDetector();
    expect(inspectOne(detector, result({ ok: false, content: "", error: "not found" }))).toBeUndefined();
  });

  it("treats 0 and false as information, not emptiness", () => {
    expect(isStructurallyEmpty(0)).toBe(false);
    expect(isStructurallyEmpty(false)).toBe(false);
    const detector = createContextRotDetector();
    expect(inspectOne(detector, result({ content: 0 }))).toBeUndefined();
  });

  it("flags shape_mismatch when a result violates the tool's declared outputSchema", () => {
    const tool: ToolDefinition = {
      name: "lookup",
      description: "x",
      inputSchema: { type: "object" },
      annotations: {
        outputSchema: {
          type: "object",
          properties: { rows: { type: "array" }, total: { type: "number" } },
          required: ["rows", "total"]
        }
      },
      execute: () => ({})
    };
    const detector = createContextRotDetector();
    // missing required `total` ⇒ shape_mismatch
    const signal = inspectOne(detector, result({ content: { rows: [] } as never }), tool);
    // NOTE: {rows: []} is ALSO structurally non-empty (has a key), so shape_mismatch is what fires.
    expect(signal?.kind).toBe("shape_mismatch");
    expect(signal?.detail).toContain("declared output schema");
    expect(Array.isArray((signal?.evidence as { errors?: unknown[] })?.errors)).toBe(true);
  });

  it("passes a result that satisfies the declared outputSchema", () => {
    const tool: ToolDefinition = {
      name: "lookup",
      description: "x",
      inputSchema: { type: "object" },
      annotations: { outputSchema: { type: "object", properties: { rows: { type: "array" } }, required: ["rows"] } },
      execute: () => ({})
    };
    expect(inspectOne(createContextRotDetector(), result({ content: { rows: [{ id: 1 }] } }), tool)).toBeUndefined();
  });

  it("uses pause for interactive runs and halt_needs_review for unattended runs", () => {
    expect(defaultContextRotDisposition(true)).toBe("pause");
    expect(defaultContextRotDisposition(false)).toBe("halt_needs_review");
    expect(inspectOne(createContextRotDetector({ interactive: true }), result({ content: [] }))?.disposition).toBe("pause");
    expect(inspectOne(createContextRotDetector({ interactive: false }), result({ content: [] }))?.disposition).toBe("halt_needs_review");
  });

  it("honors per-kind disposition overrides (e.g. observability-only continue_logged)", () => {
    const detector = createContextRotDetector({ dispositions: { empty_result_consumed: "continue_logged" } });
    const signal = inspectOne(detector, result({ content: [] }));
    expect(signal?.disposition).toBe("continue_logged");
    expect(contextRotHalts("continue_logged")).toBe(false);
    expect(contextRotHalts("pause")).toBe(true);
    expect(contextRotHalts("halt_needs_review")).toBe(true);
  });

  it("can disable a check via kinds (e.g. shape-only, never flag emptiness)", () => {
    const detector = createContextRotDetector({ kinds: ["shape_mismatch"] });
    expect(inspectOne(detector, result({ content: [] }))).toBeUndefined();
    expect(CONTEXT_ROT_KINDS_V0).toEqual(["empty_result_consumed", "shape_mismatch"]);
  });

  it("evaluateContextRot returns signals in input order, skipping healthy results", () => {
    const detector = createContextRotDetector();
    const signals = evaluateContextRot(detector, [
      { toolResult: result({ id: "a", content: { ok: 1 } }), toolCallId: "a", turn: 1 },
      { toolResult: result({ id: "b", content: [] }), toolCallId: "b", turn: 1 },
      { toolResult: result({ id: "c", content: "" }), toolCallId: "c", turn: 2 }
    ]);
    expect(signals.map((s) => s.toolCallId)).toEqual(["b", "c"]);
  });

  it("CONTEXT_ROT_KINDS_V0 contains only the two default-ON checks", () => {
    expect(CONTEXT_ROT_KINDS_V0).toEqual(["empty_result_consumed", "shape_mismatch"]);
  });

  it("CONTEXT_ROT_KINDS_ALL contains all four named checks", () => {
    expect(CONTEXT_ROT_KINDS_ALL).toContain("dangling_reference");
    expect(CONTEXT_ROT_KINDS_ALL).toContain("plan_divergence");
    expect(CONTEXT_ROT_KINDS_ALL).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// dangling_reference check
// ---------------------------------------------------------------------------
describe("context-rot: dangling_reference", () => {
  const result = (over: Partial<ToolResult>): ToolResult => ({
    id: "call_1",
    name: "apply_patch",
    ok: true,
    content: { patched: true },
    ...over
  });

  const priorOutputs = (entries: Array<[string, unknown]>) =>
    new Map(entries) as ReadonlyMap<string, import("./types.js").JsonValue>;

  it("is default-OFF: does NOT fire with createContextRotDetector() defaults + no priorOutputs", () => {
    const detector = createContextRotDetector();
    // Even with a clearly dangling result_id, the check is OFF by default.
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_1",
      turn: 3,
      toolCallArguments: { result_id: "result_abc-123-xyz" },
      priorSuccessfulOutputs: priorOutputs([])
    });
    expect(signal).toBeUndefined();
  });

  it("fires dangling_reference when an id argument was never produced by any prior successful result", () => {
    const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 3,
      toolCallArguments: { result_id: "result_abc-123-xyz" },
      priorSuccessfulOutputs: priorOutputs([["call_0", { output: "something else" }]])
    });
    expect(signal?.kind).toBe("dangling_reference");
    expect(signal?.protocol).toBe(OMEGA_CONTEXT_ROT_PROTOCOL);
    expect(signal?.toolName).toBe("apply_patch");
    expect(signal?.turn).toBe(3);
    expect((signal?.evidence as { token?: string })?.token).toBe("result_abc-123-xyz");
    expect((signal?.evidence as { argPath?: string })?.argPath).toBe("/result_id");
  });

  it("does NOT fire when the referenced id appears in a prior successful output", () => {
    const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 3,
      toolCallArguments: { result_id: "result_abc-123-xyz" },
      priorSuccessfulOutputs: priorOutputs([
        ["call_1", { id: "result_abc-123-xyz", rows: [1, 2] }]
      ])
    });
    expect(signal).toBeUndefined();
  });

  it("does NOT fire when priorSuccessfulOutputs is absent (conservative skip)", () => {
    const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 3,
      toolCallArguments: { result_id: "result_abc-123-xyz" }
      // no priorSuccessfulOutputs
    });
    expect(signal).toBeUndefined();
  });

  it("does NOT fire when toolCallArguments is absent (conservative skip)", () => {
    const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 3,
      priorSuccessfulOutputs: priorOutputs([])
      // no toolCallArguments
    });
    expect(signal).toBeUndefined();
  });

  it("flags a UUID-shaped argument that never appeared in prior outputs", () => {
    const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 4,
      toolCallArguments: { run_id: uuid },
      priorSuccessfulOutputs: priorOutputs([["call_1", { id: "other-id" }]])
    });
    expect(signal?.kind).toBe("dangling_reference");
    expect((signal?.evidence as { token?: string })?.token).toBe(uuid);
  });

  it("flags a file-path argument that never appeared in prior outputs", () => {
    const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 4,
      toolCallArguments: { file_path: "/workspace/artifacts/output.bin" },
      priorSuccessfulOutputs: priorOutputs([["call_1", { status: "ok" }]])
    });
    expect(signal?.kind).toBe("dangling_reference");
    expect((signal?.evidence as { token?: string })?.token).toBe("/workspace/artifacts/output.bin");
  });

  it("does NOT flag a file-path that IS present in a prior output (e.g. a create-file result)", () => {
    const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 4,
      toolCallArguments: { file_path: "/workspace/artifacts/output.bin" },
      priorSuccessfulOutputs: priorOutputs([
        ["call_1", { created: "/workspace/artifacts/output.bin" }]
      ])
    });
    expect(signal).toBeUndefined();
  });

  it("does NOT flag short common-word strings even when key contains 'id'", () => {
    const detector = createContextRotDetector({ kinds: ["dangling_reference"] });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 4,
      toolCallArguments: { user_id: "abc" }, // 3 chars — below threshold
      priorSuccessfulOutputs: priorOutputs([])
    });
    expect(signal).toBeUndefined();
  });

  it("honors per-kind disposition overrides for dangling_reference", () => {
    const detector = createContextRotDetector({
      kinds: ["dangling_reference"],
      dispositions: { dangling_reference: "continue_logged" }
    });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_2",
      turn: 4,
      toolCallArguments: { result_id: "result_abc-123-xyz" },
      priorSuccessfulOutputs: priorOutputs([])
    });
    expect(signal?.disposition).toBe("continue_logged");
  });

  it("findDanglingReference is exported and works standalone", () => {
    const match = findDanglingReference(
      { result_id: "result_abc-123-xyz" },
      new Map([["c0", { output: "other" }]])
    );
    expect(match?.argPath).toBe("/result_id");
    expect(match?.token).toBe("result_abc-123-xyz");
  });

  it("findDanglingReference returns undefined when all referenced ids are in prior outputs", () => {
    const match = findDanglingReference(
      { result_id: "known-id-12345678" },
      new Map([["c0", { id: "known-id-12345678" }]])
    );
    expect(match).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// plan_divergence check (reserved no-op)
// ---------------------------------------------------------------------------
describe("context-rot: plan_divergence (reserved)", () => {
  const result = (over: Partial<ToolResult>): ToolResult => ({
    id: "call_1",
    name: "execute_step",
    ok: true,
    content: { done: true },
    ...over
  });

  it("never fires even when explicitly enabled — documented reserved no-op", () => {
    const detector = createContextRotDetector({ kinds: ["plan_divergence"] });
    // Even with an explicitly enabled kind, the check returns undefined (no false positives).
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_1",
      turn: 5
    });
    expect(signal).toBeUndefined();
  });

  it("never fires in CONTEXT_ROT_KINDS_ALL mode either (zero false positives guaranteed)", () => {
    const detector = createContextRotDetector({ kinds: [...CONTEXT_ROT_KINDS_ALL] });
    const signal = detector.inspect({
      toolResult: result({}),
      toolCallId: "call_1",
      turn: 5
    });
    // No rot — plan_divergence is a no-op today.
    expect(signal).toBeUndefined();
  });

  it("plan_divergence kind + disposition plumbing is accessible without errors", () => {
    // The kind is valid in the union; no tsc error when referenced in dispositions.
    const detector = createContextRotDetector({
      kinds: ["plan_divergence"],
      dispositions: { plan_divergence: "halt_needs_review" }
    });
    expect(detector).toBeDefined();
    expect(CONTEXT_ROT_KINDS_ALL).toContain("plan_divergence");
  });
});
