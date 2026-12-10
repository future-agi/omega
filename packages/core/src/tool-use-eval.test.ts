/**
 * Focused tests for `tool-use-eval.ts` (`omega-tool-use-eval/v0`).
 *
 * Falsifiable controls per spec:
 *   1. A run that calls a tool NOT in the allowed set ⇒ flagged hallucinated, score penalized.
 *   2. A run that uses exactly the right tools ⇒ score 1.0, no findings.
 *   3. Duplicate calls ⇒ flagged redundant.
 *   4. (With expected-tools hint) a missing expected tool ⇒ flagged.
 *   5. Deterministic: identical input ⇒ identical score + findings.
 */

import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_USE_EVAL_PROTOCOL,
  asEvalJudgeResult,
  batchJudgeToolUse,
  judgeToolUse,
  type ToolUseJudgeOptions
} from "./tool-use-eval.js";
import type { ToolResult } from "./types.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Build a minimal ToolResult without requiring every field. */
function tr(id: string, name: string, content: unknown = { ok: true }): ToolResult {
  return {
    id,
    name,
    ok: true,
    content: content as import("./types.js").JsonValue
  };
}

const ALLOWED = new Set(["search", "read_file", "write_file", "calculator"]);

// ---------------------------------------------------------------------------
// Control 1: hallucinated tool
// ---------------------------------------------------------------------------

describe("hallucinated tool detection", () => {
  it("flags a call to a tool NOT in the allowed set", () => {
    const results = [tr("c1", "ghost_tool", { rows: [] })];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.kind).toBe("hallucinated");
    expect(result.findings[0]?.toolName).toBe("ghost_tool");
    expect(result.findings[0]?.callId).toBe("c1");
  });

  it("penalizes the score when a hallucinated tool is present", () => {
    const results = [tr("c1", "ghost_tool")];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    expect(result.score).toBeLessThan(1.0);
    expect(result.passed).toBe(false);
    // Default penalty is 0.3, so score should be 0.7
    expect(result.score).toBeCloseTo(0.7, 5);
  });

  it("flags multiple distinct hallucinated tools", () => {
    const results = [tr("c1", "ghost_a"), tr("c2", "ghost_b")];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    const hallucinatedFindings = result.findings.filter((f) => f.kind === "hallucinated");
    expect(hallucinatedFindings).toHaveLength(2);
    expect(result.metadata.hallucinatedTools).toContain("ghost_a");
    expect(result.metadata.hallucinatedTools).toContain("ghost_b");
    // penalty 2 * 0.3 = 0.6 ⇒ score 0.4
    expect(result.score).toBeCloseTo(0.4, 5);
  });

  it("respects custom hallucinated penalty", () => {
    const results = [tr("c1", "ghost_tool")];
    const result = judgeToolUse(results, { allowedTools: ALLOWED, penalties: { hallucinated: 0.5 } });

    expect(result.score).toBeCloseTo(0.5, 5);
  });

  it("reports hallucinated findings in the reason string", () => {
    const results = [tr("c1", "ghost_tool")];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    expect(result.reason).toContain("hallucinated");
    expect(result.reason).toContain("ghost_tool");
  });
});

// ---------------------------------------------------------------------------
// Control 2: perfect run — score 1.0, no findings
// ---------------------------------------------------------------------------

describe("perfect run (correct tools only)", () => {
  it("returns score 1.0 and no findings when all calls are in the allowed set", () => {
    const results = [tr("c1", "search", { hits: 5 }), tr("c2", "read_file", { content: "hello" })];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    expect(result.score).toBe(1.0);
    expect(result.passed).toBe(true);
    expect(result.findings).toHaveLength(0);
  });

  it("returns score 1.0 for an empty run (no tool calls at all)", () => {
    const result = judgeToolUse([], { allowedTools: ALLOWED });

    expect(result.score).toBe(1.0);
    expect(result.passed).toBe(true);
    expect(result.findings).toHaveLength(0);
  });

  it("returns score 1.0 when expected tools are all called", () => {
    const results = [tr("c1", "search"), tr("c2", "read_file")];
    const result = judgeToolUse(results, {
      allowedTools: ALLOWED,
      expectedTools: ["search", "read_file"]
    });

    expect(result.score).toBe(1.0);
    expect(result.passed).toBe(true);
    expect(result.findings).toHaveLength(0);
    expect(result.reason).toContain("correct");
  });
});

// ---------------------------------------------------------------------------
// Control 3: redundant / duplicate calls
// ---------------------------------------------------------------------------

describe("redundant call detection", () => {
  it("flags a call whose (name, content) signature was already observed", () => {
    const content = { rows: [1, 2] };
    const results = [tr("c1", "search", content), tr("c2", "search", content)];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    const redundantFindings = result.findings.filter((f) => f.kind === "redundant");
    expect(redundantFindings).toHaveLength(1);
    expect(redundantFindings[0]?.toolName).toBe("search");
    expect(redundantFindings[0]?.callId).toBe("c2");
  });

  it("does NOT flag two calls to the same tool with DIFFERENT content", () => {
    const results = [tr("c1", "search", { query: "a" }), tr("c2", "search", { query: "b" })];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    const redundantFindings = result.findings.filter((f) => f.kind === "redundant");
    expect(redundantFindings).toHaveLength(0);
  });

  it("penalizes the score for redundant calls", () => {
    const content = { hit: true };
    const results = [tr("c1", "search", content), tr("c2", "search", content)];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    // default penalty 0.1 ⇒ score 0.9
    expect(result.score).toBeCloseTo(0.9, 5);
    expect(result.passed).toBe(false);
  });

  it("flags multiple redundant calls independently", () => {
    const c = { x: 1 };
    const results = [tr("c1", "search", c), tr("c2", "search", c), tr("c3", "search", c)];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    const redundantFindings = result.findings.filter((f) => f.kind === "redundant");
    // c2 and c3 are both redundant (c1 is first)
    expect(redundantFindings).toHaveLength(2);
    expect(result.metadata.redundantCallIds).toContain("c2");
    expect(result.metadata.redundantCallIds).toContain("c3");
  });

  it("respects custom redundant penalty", () => {
    const c = { z: 99 };
    const results = [tr("c1", "calculator", c), tr("c2", "calculator", c)];
    const result = judgeToolUse(results, { allowedTools: ALLOWED, penalties: { redundant: 0.25 } });

    expect(result.score).toBeCloseTo(0.75, 5);
  });
});

// ---------------------------------------------------------------------------
// Control 4: missing expected tool
// ---------------------------------------------------------------------------

describe("missing expected tool detection", () => {
  it("flags a missing expected tool when expectedTools hint is provided", () => {
    const results = [tr("c1", "search")]; // read_file not called
    const result = judgeToolUse(results, {
      allowedTools: ALLOWED,
      expectedTools: ["search", "read_file"]
    });

    const missingFindings = result.findings.filter((f) => f.kind === "missing");
    expect(missingFindings).toHaveLength(1);
    expect(missingFindings[0]?.toolName).toBe("read_file");
  });

  it("penalizes score for a missing expected tool", () => {
    const results = [tr("c1", "search")]; // read_file missing
    const result = judgeToolUse(results, {
      allowedTools: ALLOWED,
      expectedTools: ["search", "read_file"]
    });

    // default penalty 0.2
    expect(result.score).toBeCloseTo(0.8, 5);
    expect(result.passed).toBe(false);
  });

  it("does NOT flag missing when no expectedTools hint is provided", () => {
    const results = [tr("c1", "search")];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    const missingFindings = result.findings.filter((f) => f.kind === "missing");
    expect(missingFindings).toHaveLength(0);
  });

  it("flags multiple missing expected tools independently", () => {
    const result = judgeToolUse([], {
      allowedTools: ALLOWED,
      expectedTools: ["search", "read_file", "calculator"]
    });

    const missingFindings = result.findings.filter((f) => f.kind === "missing");
    expect(missingFindings).toHaveLength(3);
    expect(result.metadata.missingTools).toEqual(["search", "read_file", "calculator"]);
    // 3 missing * 0.2 = 0.6 penalty ⇒ score 0.4
    expect(result.score).toBeCloseTo(0.4, 5);
  });
});

// ---------------------------------------------------------------------------
// Wrong-tool detection
// ---------------------------------------------------------------------------

describe("wrong_tool detection", () => {
  it("flags wrong_tool when an unexpected allowed tool is used instead of an expected one", () => {
    // Expected: calculator. Called: write_file (allowed but not expected).
    const results = [tr("c1", "write_file")];
    const result = judgeToolUse(results, {
      allowedTools: ALLOWED,
      expectedTools: ["calculator"]
    });

    const wrongFindings = result.findings.filter((f) => f.kind === "wrong_tool");
    expect(wrongFindings).toHaveLength(1);
    expect(wrongFindings[0]?.toolName).toBe("calculator");
    expect(result.metadata.wrongToolPairs[0]?.calledInstead).toBe("write_file");
  });
});

// ---------------------------------------------------------------------------
// Control 5: determinism
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("identical inputs produce identical score and findings (pure function)", () => {
    const results = [
      tr("c1", "ghost"),           // hallucinated
      tr("c2", "search", { x: 1 }),
      tr("c3", "search", { x: 1 }) // redundant
    ];
    const options: ToolUseJudgeOptions = {
      allowedTools: ALLOWED,
      expectedTools: ["read_file"]  // missing
    };

    const run1 = judgeToolUse(results, options);
    const run2 = judgeToolUse(results, options);
    const run3 = judgeToolUse(results, options);

    expect(run1.score).toBe(run2.score);
    expect(run2.score).toBe(run3.score);
    expect(run1.findings.map((f) => f.kind)).toEqual(run2.findings.map((f) => f.kind));
    expect(run2.findings.map((f) => f.kind)).toEqual(run3.findings.map((f) => f.kind));
    expect(run1.reason).toBe(run2.reason);
    expect(run2.reason).toBe(run3.reason);
  });

  it("different inputs produce different scores", () => {
    const perfect = judgeToolUse([tr("c1", "search")], { allowedTools: ALLOWED });
    const hallucinated = judgeToolUse([tr("c1", "ghost")], { allowedTools: ALLOWED });

    expect(perfect.score).not.toBe(hallucinated.score);
  });
});

// ---------------------------------------------------------------------------
// Score flooring
// ---------------------------------------------------------------------------

describe("score clamping", () => {
  it("score is floored at 0 even when total penalty exceeds 1", () => {
    // 5 hallucinated * 0.3 = 1.5 total penalty ⇒ clamped to 0
    const results = Array.from({ length: 5 }, (_, i) => tr(`c${i}`, `ghost_${i}`));
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    expect(result.score).toBe(0);
    expect(result.passed).toBe(false);
  });

  it("score is capped at 1 when there are no defects", () => {
    const result = judgeToolUse([tr("c1", "search")], { allowedTools: ALLOWED });
    expect(result.score).toBe(1.0);
  });
});

// ---------------------------------------------------------------------------
// Metadata and protocol constant
// ---------------------------------------------------------------------------

describe("metadata and protocol", () => {
  it("embeds the correct protocol constant in metadata", () => {
    const result = judgeToolUse([], { allowedTools: ALLOWED });
    expect(result.metadata.protocol).toBe(OMEGA_TOOL_USE_EVAL_PROTOCOL);
    expect(OMEGA_TOOL_USE_EVAL_PROTOCOL).toBe("omega-tool-use-eval/v0");
  });

  it("reports correct allowedToolCount, calledToolCount, uniqueCalledTools", () => {
    const results = [tr("c1", "search"), tr("c2", "search"), tr("c3", "read_file")];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });

    expect(result.metadata.allowedToolCount).toBe(ALLOWED.size);
    expect(result.metadata.calledToolCount).toBe(3);
    expect(result.metadata.uniqueCalledTools).toEqual(["read_file", "search"]); // sorted
  });

  it("default judgeId is tool.use_correctness", () => {
    const result = judgeToolUse([], { allowedTools: ALLOWED });
    expect(result.id).toBe("tool.use_correctness");
    expect(result.kind).toBe("tool.use_correctness");
  });

  it("custom judgeId is honored", () => {
    const result = judgeToolUse([], { allowedTools: ALLOWED }, "my_judge");
    expect(result.id).toBe("my_judge");
  });

  it("weight and required defaults are 1 and true", () => {
    const result = judgeToolUse([], { allowedTools: ALLOWED });
    expect(result.weight).toBe(1);
    expect(result.required).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Threshold
// ---------------------------------------------------------------------------

describe("threshold", () => {
  it("custom threshold allows a penalized score to still pass", () => {
    const results = [tr("c1", "ghost")]; // score 0.7 with default penalty
    // threshold 0.6 ⇒ 0.7 >= 0.6 ⇒ passed
    const result = judgeToolUse(results, { allowedTools: ALLOWED }, "j", 1, true, 0.6);
    expect(result.passed).toBe(true);
    expect(result.score).toBeCloseTo(0.7, 5);
  });

  it("default threshold 1.0 means any defect causes failure", () => {
    const results = [tr("c1", "ghost")];
    const result = judgeToolUse(results, { allowedTools: ALLOWED });
    expect(result.passed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// asEvalJudgeResult bridge
// ---------------------------------------------------------------------------

describe("asEvalJudgeResult bridge", () => {
  it("projects to a shape compatible with EvalJudgeResult (score, passed, weight, required, reason, metadata)", () => {
    const judgeResult = judgeToolUse([tr("c1", "ghost")], { allowedTools: ALLOWED });
    const projected = asEvalJudgeResult(judgeResult);

    expect(typeof projected.id).toBe("string");
    expect(typeof projected.kind).toBe("string");
    expect(typeof projected.score).toBe("number");
    expect(typeof projected.passed).toBe("boolean");
    expect(typeof projected.weight).toBe("number");
    expect(typeof projected.required).toBe("boolean");
    expect(typeof projected.reason).toBe("string");
    expect(projected.metadata?.protocol).toBe(OMEGA_TOOL_USE_EVAL_PROTOCOL);
  });

  it("forwards score and passed faithfully", () => {
    const judgeResult = judgeToolUse([], { allowedTools: ALLOWED });
    const projected = asEvalJudgeResult(judgeResult);

    expect(projected.score).toBe(1.0);
    expect(projected.passed).toBe(true);
  });

  it("uses kind override when provided", () => {
    const judgeResult = judgeToolUse([], { allowedTools: ALLOWED });
    const projected = asEvalJudgeResult(judgeResult, "tool.success_rate");
    expect(projected.kind).toBe("tool.success_rate");
  });
});

// ---------------------------------------------------------------------------
// batchJudgeToolUse
// ---------------------------------------------------------------------------

describe("batchJudgeToolUse", () => {
  it("returns one result per entry in input order", () => {
    const batch = batchJudgeToolUse([
      { toolResults: [tr("c1", "search")], options: { allowedTools: ALLOWED } },
      { toolResults: [tr("c1", "ghost")], options: { allowedTools: ALLOWED } },
      { toolResults: [], options: { allowedTools: ALLOWED } }
    ]);

    expect(batch).toHaveLength(3);
    expect(batch[0]?.score).toBe(1.0);
    expect(batch[1]?.score).toBeCloseTo(0.7, 5);
    expect(batch[2]?.score).toBe(1.0);
  });
});

// ---------------------------------------------------------------------------
// Allowed-set as array (not just Set)
// ---------------------------------------------------------------------------

describe("allowedTools as array", () => {
  it("accepts an array for allowedTools (not just a Set)", () => {
    const results = [tr("c1", "search")];
    const result = judgeToolUse(results, { allowedTools: ["search", "read_file"] });

    expect(result.score).toBe(1.0);
    expect(result.findings).toHaveLength(0);
  });

  it("flags a hallucinated call when allowedTools is an array", () => {
    const results = [tr("c1", "ghost")];
    const result = judgeToolUse(results, { allowedTools: ["search"] });

    expect(result.findings[0]?.kind).toBe("hallucinated");
  });
});

// ---------------------------------------------------------------------------
// Combined defects in one run
// ---------------------------------------------------------------------------

describe("combined defects in one run", () => {
  it("reports hallucinated + redundant + missing findings together", () => {
    const c = { v: 42 };
    // Allowed: search + read_file + write_file. Expected: search + read_file + write_file.
    // Results: ghost (hallucinated), search×2 same content (redundant), write_file (ok).
    // read_file is expected but never called. Because all called allowed tools (search, write_file)
    // ARE in expectedTools, none of them qualify as a non-expected substitution → missing fires.
    const narrowAllowed = new Set(["search", "read_file", "write_file"]);
    const results = [
      tr("c1", "ghost"),              // hallucinated
      tr("c2", "search", c),
      tr("c3", "search", c),          // redundant
      tr("c4", "write_file", { ok: true })
    ];
    const options: ToolUseJudgeOptions = {
      allowedTools: narrowAllowed,
      // read_file is expected but never called; search + write_file ARE in expected set so
      // they don't count as substitutions.
      expectedTools: ["search", "read_file", "write_file"]
    };
    const result = judgeToolUse(results, options);

    const kinds = result.findings.map((f) => f.kind);
    expect(kinds).toContain("hallucinated");
    expect(kinds).toContain("redundant");
    expect(kinds).toContain("missing");
    expect(result.metadata.missingTools).toContain("read_file");

    // Total penalty: 0.3 (hallucinated) + 0.1 (redundant) + 0.2 (missing) = 0.6 ⇒ score 0.4
    expect(result.score).toBeCloseTo(0.4, 5);
    expect(result.passed).toBe(false);
  });
});
