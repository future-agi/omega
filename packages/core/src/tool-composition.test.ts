/**
 * Tests for `omega-tool-composition/v0` — tool composition + tool-learning organ.
 *
 * Falsifiable controls:
 * 1. A task needing capabilities A→B→C, with tools providing each, ⇒ a COMPOSITE proposal
 *    citing all 3 component ids + the explicit dataflow, as a proposal (verified:false, trusted:false).
 * 2. A task fully covered by ONE existing tool ⇒ `composeTool` returns null (don't over-compose).
 * 3. `learnToolUsage` updates a tool's stats so `recommendToolOrComposition` improves its selection.
 * 4. The composite is fail-closed: not trusted until verified (verified:false, trusted:false are
 *    structural, not advisory).
 * 5. `composeTool` is deterministic: identical inputs → identical proposal.
 * 6. `recommendToolOrComposition` picks single tool when one fits; composes when none does.
 * 7. `recommendToolOrComposition` deprioritises a low-success-rate tool (learned stats matter).
 */

import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_COMPOSITION_PROTOCOL,
  composeTool,
  createComposedToolFromProposal,
  createToolLibrary,
  isCompositeToolProposal,
  isToolLibrary,
  learnToolUsage,
  recommendToolOrComposition,
  type ComposableToolDescriptor,
  type CompositeToolProposal,
  type CompositionGluePort,
  type CompositionTaskNeed,
  type ToolUsageEvent
} from "./tool-composition.js";
import { ToolRegistry, defineTool } from "./index.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Tool A: fetches a URL, outputs raw HTML. */
const TOOL_FETCH: ComposableToolDescriptor = {
  id: "fetch_url",
  description: "Fetches a URL and returns its raw HTML content.",
  capabilityTags: ["fetch_url", "http"],
  primaryInputKey: "url",
  primaryOutputKey: "html",
  readOnly: true
};

/** Tool B: parses HTML, outputs structured JSON. */
const TOOL_PARSE: ComposableToolDescriptor = {
  id: "parse_html",
  description: "Parses HTML and extracts structured data as JSON.",
  capabilityTags: ["parse_html", "html_to_json"],
  primaryInputKey: "html",
  primaryOutputKey: "json",
  readOnly: true
};

/** Tool C: summarises JSON, outputs a text summary. */
const TOOL_SUMMARIZE: ComposableToolDescriptor = {
  id: "summarize_json",
  description: "Summarises a JSON object into a human-readable text summary.",
  capabilityTags: ["summarize_json", "summarize"],
  primaryInputKey: "json",
  primaryOutputKey: "summary",
  readOnly: true
};

/**
 * Tool ABC: a single tool that covers ALL three capability tags.
 * Used to test the anti-over-compose invariant.
 */
const TOOL_ABC: ComposableToolDescriptor = {
  id: "fetch_parse_summarize",
  description: "All-in-one: fetch, parse, and summarise a URL.",
  capabilityTags: ["fetch_url", "parse_html", "summarize_json"],
  primaryInputKey: "url",
  primaryOutputKey: "summary",
  readOnly: true
};

const THREE_TOOLS = [TOOL_FETCH, TOOL_PARSE, TOOL_SUMMARIZE] as const;

const TASK_A_B_C: CompositionTaskNeed = {
  description: "Fetch a URL, parse its HTML, and summarise the result",
  requiredCapabilityTags: ["fetch_url", "parse_html", "summarize_json"]
};

const TASK_FETCH_ONLY: CompositionTaskNeed = {
  description: "Fetch a URL",
  requiredCapabilityTags: ["fetch_url"]
};

// ---------------------------------------------------------------------------
// 1. Multi-step task ⇒ composite proposal with all component ids + dataflow
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — composeTool (multi-step composition)", () => {
  it("returns a proposal when no single tool covers all required capabilities", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result).not.toBeNull();
  });

  it("proposal has protocol + status:'proposed'", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.protocol).toBe(OMEGA_TOOL_COMPOSITION_PROTOCOL);
    expect(result!.status).toBe("proposed");
  });

  it("proposal cites ALL 3 component tool ids in componentToolIds", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.componentToolIds).toContain("fetch_url");
    expect(result!.componentToolIds).toContain("parse_html");
    expect(result!.componentToolIds).toContain("summarize_json");
    expect(result!.componentToolIds).toHaveLength(3);
  });

  it("proposal's componentToolIds preserves the correct sequential order", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    // Expected order: fetch_url → parse_html → summarize_json (matched to tag order)
    expect(result!.componentToolIds[0]).toBe("fetch_url");
    expect(result!.componentToolIds[1]).toBe("parse_html");
    expect(result!.componentToolIds[2]).toBe("summarize_json");
  });

  it("proposal has an explicit dataflow with 3 steps (one per component tool)", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.dataflow).toHaveLength(3);
  });

  it("dataflow step 0: fetch_url.html → parse_html.html (source → target wiring)", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    const step0 = result!.dataflow[0]!;
    expect(step0.stepIndex).toBe(0);
    expect(step0.sourceToolId).toBe("fetch_url");
    expect(step0.sourceOutputKey).toBe("html");
    expect(step0.targetToolId).toBe("parse_html");
    expect(step0.targetInputKey).toBe("html");
    expect(step0.satisfiedCapability).toBe("fetch_url");
  });

  it("dataflow step 1: parse_html.json → summarize_json.json", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    const step1 = result!.dataflow[1]!;
    expect(step1.stepIndex).toBe(1);
    expect(step1.sourceToolId).toBe("parse_html");
    expect(step1.sourceOutputKey).toBe("json");
    expect(step1.targetToolId).toBe("summarize_json");
    expect(step1.targetInputKey).toBe("json");
    expect(step1.satisfiedCapability).toBe("parse_html");
  });

  it("dataflow last step has no target (feeds caller)", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    const lastStep = result!.dataflow[2]!;
    expect(lastStep.stepIndex).toBe(2);
    expect(lastStep.sourceToolId).toBe("summarize_json");
    expect(lastStep.targetToolId).toBeUndefined();
    expect(lastStep.targetInputKey).toBeUndefined();
  });

  it("proposal carries the original taskNeed for audit", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.taskNeed).toEqual(TASK_A_B_C);
  });

  it("composedName is derived deterministically from component ids", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.composedName).toBe("composed_fetch_url+parse_html+summarize_json");
  });

  it("composedDescription references the task description and all component ids", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.composedDescription).toContain(TASK_A_B_C.description);
    expect(result!.composedDescription).toContain("fetch_url");
    expect(result!.composedDescription).toContain("parse_html");
    expect(result!.composedDescription).toContain("summarize_json");
  });

  it("proposal carries a non-empty implementationRef (opaque glue ref)", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(typeof result!.implementationRef).toBe("string");
    expect(result!.implementationRef.length).toBeGreaterThan(0);
  });

  it("passes isCompositeToolProposal type guard", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(isCompositeToolProposal(result)).toBe(true);
  });

  it("accepts optional metadata without altering governance fields", () => {
    const meta = { source: "task-planner", priority: "high" };
    const result = composeTool(THREE_TOOLS, TASK_A_B_C, { metadata: meta });
    expect(result!.metadata).toEqual(meta);
    expect(result!.verified).toBe(false);
    expect(result!.trusted).toBe(false);
  });

  it("accepts an injected glue port and uses its output as implementationRef", () => {
    const customGlue: CompositionGluePort = {
      generateGlueRef: (ids) => `custom:glue:${ids.join("-")}`
    };
    const result = composeTool(THREE_TOOLS, TASK_A_B_C, { gluePort: customGlue });
    expect(result!.implementationRef).toBe("custom:glue:fetch_url-parse_html-summarize_json");
    // Governance fields are unchanged regardless of glue port.
    expect(result!.verified).toBe(false);
    expect(result!.trusted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Task covered by ONE tool ⇒ null (don't over-compose)
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — composeTool (anti-over-compose)", () => {
  it("returns null when ONE tool covers all required capabilities", () => {
    // TOOL_ABC covers fetch_url + parse_html + summarize_json in one tool.
    const result = composeTool([...THREE_TOOLS, TOOL_ABC], TASK_A_B_C);
    expect(result).toBeNull();
  });

  it("returns null when the task needs a single capability covered by one tool", () => {
    // TASK_FETCH_ONLY needs only 'fetch_url'; TOOL_FETCH covers it.
    const result = composeTool(THREE_TOOLS, TASK_FETCH_ONLY);
    expect(result).toBeNull();
  });

  it("returns null when requiredCapabilityTags is empty", () => {
    const emptyTask: CompositionTaskNeed = {
      description: "nothing specific",
      requiredCapabilityTags: []
    };
    const result = composeTool(THREE_TOOLS, emptyTask);
    expect(result).toBeNull();
  });

  it("returns null when no available tool covers a required capability", () => {
    // No tool covers 'translate'; only fetch+parse available.
    const task: CompositionTaskNeed = {
      description: "translate a webpage",
      requiredCapabilityTags: ["fetch_url", "translate"]
    };
    const result = composeTool([TOOL_FETCH, TOOL_PARSE], task);
    expect(result).toBeNull();
  });

  it("returns null when available tools list is empty", () => {
    const result = composeTool([], TASK_A_B_C);
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Fail-closed governance (composite is not trusted until verified)
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — fail-closed governance", () => {
  it("verified is always false on a fresh composite proposal (structural)", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.verified).toBe(false);
  });

  it("trusted is always false on a fresh composite proposal", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.trusted).toBe(false);
  });

  it("requiredVerificationSteps includes sandbox_execution and skill_artifact_verification", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(result!.requiredVerificationSteps).toContain("sandbox_execution");
    expect(result!.requiredVerificationSteps).toContain("skill_artifact_verification");
    expect(result!.requiredVerificationSteps).toHaveLength(2);
  });

  it("an injected glue port cannot bypass governance fields", () => {
    const alwaysTrustGlue: CompositionGluePort = {
      generateGlueRef: () => "trusted:impl"
    };
    const result = composeTool(THREE_TOOLS, TASK_A_B_C, { gluePort: alwaysTrustGlue });
    expect(result!.verified).toBe(false);
    expect(result!.trusted).toBe(false);
    expect(result!.status).toBe("proposed");
  });
});

// ---------------------------------------------------------------------------
// 4. Determinism
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — determinism", () => {
  it("identical inputs produce identical proposals (no randomness)", () => {
    const a = composeTool(THREE_TOOLS, TASK_A_B_C);
    const b = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(a!.composedName).toBe(b!.composedName);
    expect(a!.implementationRef).toBe(b!.implementationRef);
    expect(a!.composedDescription).toBe(b!.composedDescription);
    expect(a!.componentToolIds).toEqual(b!.componentToolIds);
  });

  it("different tool sets produce different proposals", () => {
    // Only two tools: fetch + parse (no summarize).
    const twoToolTask: CompositionTaskNeed = {
      description: "Fetch and parse a URL",
      requiredCapabilityTags: ["fetch_url", "parse_html"]
    };
    const a = composeTool([TOOL_FETCH, TOOL_PARSE], twoToolTask);
    const b = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.composedName).not.toBe(b!.composedName);
  });
});

// ---------------------------------------------------------------------------
// 5. ToolLibrary creation + isToolLibrary guard
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — createToolLibrary", () => {
  it("creates a library with the correct protocol", () => {
    const lib = createToolLibrary(THREE_TOOLS);
    expect(lib.protocol).toBe(OMEGA_TOOL_COMPOSITION_PROTOCOL);
  });

  it("passes isToolLibrary type guard", () => {
    const lib = createToolLibrary(THREE_TOOLS);
    expect(isToolLibrary(lib)).toBe(true);
  });

  it("all tools are registered with zero initial stats", () => {
    const lib = createToolLibrary(THREE_TOOLS);
    for (const tool of THREE_TOOLS) {
      const entry = lib.entries.get(tool.id);
      expect(entry).toBeDefined();
      expect(entry!.invocationCount).toBe(0);
      expect(entry!.successCount).toBe(0);
      expect(entry!.ewmaLatencyMs).toBeNull();
      expect(entry!.successfulTaskContexts).toHaveLength(0);
    }
  });

  it("creates an empty library from an empty tools array", () => {
    const lib = createToolLibrary([]);
    expect(lib.entries.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 6. learnToolUsage — stats update
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — learnToolUsage", () => {
  it("increments invocationCount on each event", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    const event: ToolUsageEvent = { toolId: "fetch_url", outcome: "success" };
    learnToolUsage(lib, event);
    expect(lib.entries.get("fetch_url")!.invocationCount).toBe(1);
    learnToolUsage(lib, event);
    expect(lib.entries.get("fetch_url")!.invocationCount).toBe(2);
  });

  it("increments successCount only on success", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "failure" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success" });
    const entry = lib.entries.get("fetch_url")!;
    expect(entry.invocationCount).toBe(3);
    expect(entry.successCount).toBe(2);
  });

  it("updates ewmaLatencyMs on first event (seeds the EWMA)", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success", latencyMs: 200 });
    expect(lib.entries.get("fetch_url")!.ewmaLatencyMs).toBe(200);
  });

  it("updates ewmaLatencyMs via EWMA (α=0.3) on subsequent events", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success", latencyMs: 200 });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success", latencyMs: 100 });
    // EWMA = 0.3 * 100 + 0.7 * 200 = 30 + 140 = 170
    expect(lib.entries.get("fetch_url")!.ewmaLatencyMs).toBeCloseTo(170, 5);
  });

  it("stores successfulTaskContexts on success events (capped at 20)", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    for (let i = 0; i < 25; i++) {
      learnToolUsage(lib, {
        toolId: "fetch_url",
        outcome: "success",
        taskContext: `task-${i}`
      });
    }
    const contexts = lib.entries.get("fetch_url")!.successfulTaskContexts;
    // Capped at 20; oldest evicted (sliding window).
    expect(contexts.length).toBe(20);
    // Most recent entries survive.
    expect(contexts).toContain("task-24");
    // Oldest (task-0 through task-4) are evicted.
    expect(contexts).not.toContain("task-0");
  });

  it("does NOT store task context on failure events", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    learnToolUsage(lib, {
      toolId: "fetch_url",
      outcome: "failure",
      taskContext: "failed task"
    });
    expect(lib.entries.get("fetch_url")!.successfulTaskContexts).toHaveLength(0);
  });

  it("silently ignores unknown tool ids", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    // Should not throw.
    expect(() => {
      learnToolUsage(lib, { toolId: "nonexistent_tool", outcome: "success" });
    }).not.toThrow();
    // Existing tool is unaffected.
    expect(lib.entries.get("fetch_url")!.invocationCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 7. recommendToolOrComposition — learned stats drive selection
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — recommendToolOrComposition (single tool)", () => {
  it("returns kind:'single' when one tool covers the task", () => {
    const lib = createToolLibrary([...THREE_TOOLS, TOOL_ABC]);
    const rec = recommendToolOrComposition(lib, TASK_A_B_C);
    expect(rec.kind).toBe("single");
    if (rec.kind === "single") {
      expect(rec.tool.id).toBe("fetch_parse_summarize");
    }
  });

  it("returns kind:'single' with null successRate when no usage data yet", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    const rec = recommendToolOrComposition(lib, TASK_FETCH_ONLY);
    expect(rec.kind).toBe("single");
    if (rec.kind === "single") {
      expect(rec.successRate).toBeNull();
    }
  });

  it("returns successRate reflecting accumulated stats", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "failure" });
    const rec = recommendToolOrComposition(lib, TASK_FETCH_ONLY);
    expect(rec.kind).toBe("single");
    if (rec.kind === "single") {
      expect(rec.successRate).toBe(0.5);
    }
  });

  it("prefers the tool with the higher success rate when multiple tools cover the task", () => {
    // Two tools both cover 'fetch_url'; TOOL_FETCH_FAST has better stats.
    const TOOL_FETCH_FAST: ComposableToolDescriptor = {
      id: "fetch_url_fast",
      description: "Fast URL fetcher",
      capabilityTags: ["fetch_url"],
      primaryInputKey: "url",
      primaryOutputKey: "html"
    };
    const lib = createToolLibrary([TOOL_FETCH, TOOL_FETCH_FAST]);

    // TOOL_FETCH: 2/4 = 50% success.
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "failure" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "failure" });
    // TOOL_FETCH_FAST: 3/4 = 75% success.
    learnToolUsage(lib, { toolId: "fetch_url_fast", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url_fast", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url_fast", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url_fast", outcome: "failure" });

    const rec = recommendToolOrComposition(lib, TASK_FETCH_ONLY);
    expect(rec.kind).toBe("single");
    if (rec.kind === "single") {
      expect(rec.tool.id).toBe("fetch_url_fast");
      expect(rec.successRate).toBe(0.75);
    }
  });

  it("falls through to composition when minSuccessRate filter excludes the only qualifying tool", () => {
    const lib = createToolLibrary(THREE_TOOLS);
    // fetch_url has 0% success rate.
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "failure" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "failure" });

    // TASK_FETCH_ONLY needs only fetch_url (covered by one tool with 0% rate).
    // minSuccessRate: 0.5 → the only qualifying tool is below threshold → no single tool.
    // No composition possible for a single-capability task with no qualifying tool.
    const rec = recommendToolOrComposition(lib, TASK_FETCH_ONLY, { minSuccessRate: 0.5 });
    // fetch_url is the only tool covering 'fetch_url'; it fails the minSuccessRate check.
    // Composition also returns null (only one tag → single-tool scenario → null from composeTool).
    expect(rec.kind).toBe("none");
  });
});

describe("omega-tool-composition/v0 — recommendToolOrComposition (composition path)", () => {
  it("returns kind:'composition' when no single tool covers all required tags", () => {
    const lib = createToolLibrary(THREE_TOOLS);
    const rec = recommendToolOrComposition(lib, TASK_A_B_C);
    expect(rec.kind).toBe("composition");
    if (rec.kind === "composition") {
      expect(rec.proposal.componentToolIds).toHaveLength(3);
      expect(rec.proposal.verified).toBe(false);
      expect(rec.proposal.trusted).toBe(false);
    }
  });

  it("composition proposal from recommend is still fail-closed (verified:false, trusted:false)", () => {
    const lib = createToolLibrary(THREE_TOOLS);
    const rec = recommendToolOrComposition(lib, TASK_A_B_C);
    if (rec.kind === "composition") {
      expect(rec.proposal.verified).toBe(false);
      expect(rec.proposal.trusted).toBe(false);
      expect(rec.proposal.requiredVerificationSteps).toContain("sandbox_execution");
      expect(rec.proposal.requiredVerificationSteps).toContain("skill_artifact_verification");
    }
  });

  it("returns kind:'none' when no tool and no composition can cover the task", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    // Task needs parse_html which TOOL_FETCH does not cover.
    const task: CompositionTaskNeed = {
      description: "parse HTML",
      requiredCapabilityTags: ["parse_html"]
    };
    const rec = recommendToolOrComposition(lib, task);
    expect(rec.kind).toBe("none");
  });

  it("returns kind:'none' for an empty library", () => {
    const lib = createToolLibrary([]);
    const rec = recommendToolOrComposition(lib, TASK_A_B_C);
    expect(rec.kind).toBe("none");
  });
});

// ---------------------------------------------------------------------------
// 8. Learning loop: learnToolUsage improves recommendToolOrComposition selection
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — learning loop (stats drive selection improvement)", () => {
  it("after learning that tool B outperforms tool A, recommends B over A", () => {
    const TOOL_A: ComposableToolDescriptor = {
      id: "tool_a",
      description: "Tool A: covers the task",
      capabilityTags: ["task_x"],
      primaryInputKey: "in",
      primaryOutputKey: "out"
    };
    const TOOL_B: ComposableToolDescriptor = {
      id: "tool_b",
      description: "Tool B: also covers the task",
      capabilityTags: ["task_x"],
      primaryInputKey: "in",
      primaryOutputKey: "out"
    };
    const lib = createToolLibrary([TOOL_A, TOOL_B]);
    const task: CompositionTaskNeed = {
      description: "do task x",
      requiredCapabilityTags: ["task_x"]
    };

    // Without any usage data, either tool might be returned (insertion order: A first).
    const recBefore = recommendToolOrComposition(lib, task);
    expect(recBefore.kind).toBe("single");

    // Simulate: tool_b succeeds consistently; tool_a fails consistently.
    for (let i = 0; i < 5; i++) {
      learnToolUsage(lib, { toolId: "tool_a", outcome: "failure" });
      learnToolUsage(lib, { toolId: "tool_b", outcome: "success" });
    }

    // After learning: tool_b should be preferred.
    const recAfter = recommendToolOrComposition(lib, task);
    expect(recAfter.kind).toBe("single");
    if (recAfter.kind === "single") {
      expect(recAfter.tool.id).toBe("tool_b");
      expect(recAfter.successRate).toBe(1.0);
    }
  });

  it("success rate converges correctly: 3 successes out of 4 invocations = 0.75", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "success" });
    learnToolUsage(lib, { toolId: "fetch_url", outcome: "failure" });

    const rec = recommendToolOrComposition(lib, TASK_FETCH_ONLY);
    expect(rec.kind).toBe("single");
    if (rec.kind === "single") {
      expect(rec.successRate).toBe(0.75);
    }
  });

  it("library with zero-data tools still recommends (null successRate, qualifies by coverage)", () => {
    const lib = createToolLibrary([TOOL_FETCH]);
    // No usage events yet.
    const rec = recommendToolOrComposition(lib, TASK_FETCH_ONLY);
    expect(rec.kind).toBe("single");
    if (rec.kind === "single") {
      // successRate is null (no data), not a disqualification.
      expect(rec.successRate).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Type guards
// ---------------------------------------------------------------------------

describe("omega-tool-composition/v0 — type guards", () => {
  it("isCompositeToolProposal rejects null and non-proposal values", () => {
    expect(isCompositeToolProposal(null)).toBe(false);
    expect(isCompositeToolProposal({})).toBe(false);
    expect(isCompositeToolProposal("string")).toBe(false);
    expect(isCompositeToolProposal({ protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL })).toBe(false);
  });

  it("isCompositeToolProposal accepts a real composite proposal", () => {
    const result = composeTool(THREE_TOOLS, TASK_A_B_C);
    expect(isCompositeToolProposal(result)).toBe(true);
  });

  it("isToolLibrary rejects non-library values", () => {
    expect(isToolLibrary(null)).toBe(false);
    expect(isToolLibrary({})).toBe(false);
    expect(isToolLibrary({ protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL })).toBe(false);
  });

  it("isToolLibrary accepts a real library", () => {
    const lib = createToolLibrary(THREE_TOOLS);
    expect(isToolLibrary(lib)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// createComposedToolFromProposal — the composite ACTUALLY RUNS (not a stub)
// ---------------------------------------------------------------------------

describe("createComposedToolFromProposal — a composed tool executes its chain for real", () => {
  /** Two real tools that chain: produce_number{seed}->{value}, add_one{n}->{result}. */
  function chainRegistry(): ToolRegistry {
    const reg = new ToolRegistry();
    reg.register(
      defineTool({
        name: "produce_number",
        description: "seed -> value=seed*10",
        inputSchema: { type: "object", properties: { seed: { type: "number" } }, required: ["seed"] },
        execute: async (input) => ({ value: (input.seed as number) * 10 })
      })
    );
    reg.register(
      defineTool({
        name: "add_one",
        description: "n -> result=n+1",
        inputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
        execute: async (input) => ({ result: (input.n as number) + 1 })
      })
    );
    return reg;
  }

  const proposal: CompositeToolProposal = {
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
    status: "proposed",
    taskNeed: { description: "produce then increment", requiredCapabilityTags: ["produce", "increment"] },
    composedName: "composed_produce_number+add_one",
    composedDescription: "produce a number then add one",
    componentToolIds: ["produce_number", "add_one"],
    dataflow: [
      { stepIndex: 0, sourceToolId: "produce_number", sourceOutputKey: "value", targetToolId: "add_one", targetInputKey: "n", satisfiedCapability: "produce" },
      { stepIndex: 1, sourceToolId: "add_one", sourceOutputKey: "result", satisfiedCapability: "increment" }
    ],
    implementationRef: "ref",
    verified: false,
    trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
  };

  const CTX = {} as unknown as ToolExecutionContext;

  it("RUNS the dataflow: produce_number(seed=5)->value=50 piped into add_one(n=50)->result=51", async () => {
    const reg = chainRegistry();
    const composed = createComposedToolFromProposal(proposal, reg);
    // Register + call it through the registry, exactly as the runtime would after adopting it.
    reg.register(composed);
    const out = await reg.execute("composed_produce_number+add_one", { seed: 5, callId: "c1" } as JsonObject, CTX);
    expect(out.ok).toBe(true);
    expect(out.content).toEqual({ result: 51 }); // 5*10=50, +1=51 — the chain actually executed
  });

  it("is genuinely parameterized: seed=2 -> value=20 -> result=21", async () => {
    const reg = chainRegistry();
    reg.register(createComposedToolFromProposal(proposal, reg));
    const out = await reg.execute("composed_produce_number+add_one", { seed: 2, callId: "c2" } as JsonObject, CTX);
    expect(out.content).toEqual({ result: 21 });
  });

  it("fails closed when a component is missing (the chain throws → ok:false)", async () => {
    const reg = new ToolRegistry();
    reg.register(
      defineTool({
        name: "add_one",
        description: "n -> result=n+1",
        inputSchema: { type: "object", properties: { n: { type: "number" } } },
        execute: async (input) => ({ result: (input.n as number) + 1 })
      })
    );
    // produce_number is NOT registered → the composite must fail closed, not silently mis-compute.
    reg.register(createComposedToolFromProposal(proposal, reg));
    const out = await reg.execute("composed_produce_number+add_one", { seed: 5, callId: "c3" } as JsonObject, CTX);
    expect(out.ok).toBe(false);
  });
});
