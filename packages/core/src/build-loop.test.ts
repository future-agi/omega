/**
 * Tests for `omega-build-loop/v0` — the BUILDING-PATH loop composing the tool organs.
 *
 * Falsifiable controls:
 * 1. A need covered by ONE tool ⇒ `use` (no building; references the existing tool).
 * 2. A multi-step need (no single tool, but a chain covers it) ⇒ `compose` (carries a composite proposal).
 * 3. An UNCOVERED need (no tool, no composition) ⇒ `forge` (carries a synthesis proposal for the gap).
 * 4. An UNDERPERFORMING covering tool (low learned success rate, with evidence) ⇒ `improve`
 *    (carries an improvement proposal) rather than `use`.
 * 5. Deterministic: identical inputs ⇒ identical decisions.
 * 6. Fail-closed: every build outcome's embedded proposal is verified:false (never trusted/applied).
 * 7. Read-only: the loop never mutates the library.
 * 8. Evidence gate: a covering tool with NO usage data is `use`, not `improve` (no evidence against it).
 * 9. Injected codegen ports are honoured (forge + improve route through them).
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMPROVEMENT_THRESHOLD,
  OMEGA_BUILD_LOOP_PROTOCOL,
  isBuildDecision,
  isComposeDecision,
  isForgeDecision,
  isImproveDecision,
  isUseDecision,
  runBuildLoop,
  type BuildDecision
} from "./build-loop.js";
import {
  createToolLibrary,
  learnToolUsage,
  type ComposableToolDescriptor,
  type CompositionGluePort,
  type CompositionTaskNeed,
  type ToolLibrary
} from "./tool-composition.js";
import {
  OMEGA_TOOL_FORGE_PROTOCOL,
  type ToolForgeCodegenPort
} from "./tool-forge.js";
import { OMEGA_TOOL_COMPOSITION_PROTOCOL } from "./tool-composition.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A single tool that covers a one-capability need on its own. */
const TOOL_SEARCH: ComposableToolDescriptor = {
  id: "web_search",
  description: "Searches the web and returns ranked results.",
  capabilityTags: ["web_search", "search"],
  primaryInputKey: "query",
  primaryOutputKey: "results",
  readOnly: true
};

/** Tool A of a 3-step pipeline: fetch. */
const TOOL_FETCH: ComposableToolDescriptor = {
  id: "fetch_url",
  description: "Fetches a URL and returns its raw HTML.",
  capabilityTags: ["fetch_url"],
  primaryInputKey: "url",
  primaryOutputKey: "html",
  readOnly: true
};

/** Tool B: parse. */
const TOOL_PARSE: ComposableToolDescriptor = {
  id: "parse_html",
  description: "Parses HTML into structured JSON.",
  capabilityTags: ["parse_html"],
  primaryInputKey: "html",
  primaryOutputKey: "json",
  readOnly: true
};

/** Tool C: summarize. */
const TOOL_SUMMARIZE: ComposableToolDescriptor = {
  id: "summarize_json",
  description: "Summarises a JSON object into text.",
  capabilityTags: ["summarize_json"],
  primaryInputKey: "json",
  primaryOutputKey: "summary",
  readOnly: true
};

/** A library with the single search tool only. */
function searchLibrary(): ToolLibrary {
  return createToolLibrary([TOOL_SEARCH]);
}

/** A library with the three pipeline tools (no single tool covers the chain). */
function pipelineLibrary(): ToolLibrary {
  return createToolLibrary([TOOL_FETCH, TOOL_PARSE, TOOL_SUMMARIZE]);
}

const SINGLE_NEED: CompositionTaskNeed = {
  description: "Search the web for a topic.",
  requiredCapabilityTags: ["web_search"]
};

const PIPELINE_NEED: CompositionTaskNeed = {
  description: "Fetch a page, parse it, and summarise it.",
  requiredCapabilityTags: ["fetch_url", "parse_html", "summarize_json"]
};

const UNCOVERED_NEED: CompositionTaskNeed = {
  description: "Transcribe an audio file to text.",
  requiredCapabilityTags: ["transcribe_audio"]
};

// ---------------------------------------------------------------------------
// 1. Covered by one tool ⇒ use
// ---------------------------------------------------------------------------

describe("runBuildLoop: use", () => {
  it("returns `use` when a single existing tool covers the need (no building)", () => {
    const decision = runBuildLoop(SINGLE_NEED, searchLibrary());

    expect(decision.action).toBe("use");
    expect(isUseDecision(decision)).toBe(true);
    expect(decision.protocol).toBe(OMEGA_BUILD_LOOP_PROTOCOL);
    if (decision.action === "use") {
      expect(decision.tool.id).toBe("web_search");
      // No usage observed yet ⇒ no learned success rate.
      expect(decision.successRate).toBeNull();
    }
    expect(isBuildDecision(decision)).toBe(true);
  });

  it("returns `use` for a covering tool that is well-performing (high success rate)", () => {
    const lib = searchLibrary();
    // 10/10 successes ⇒ success rate 1.0, well above threshold.
    for (let i = 0; i < 10; i++) {
      learnToolUsage(lib, { toolId: "web_search", outcome: "success" });
    }

    const decision = runBuildLoop(SINGLE_NEED, lib);
    expect(decision.action).toBe("use");
    if (decision.action === "use") {
      expect(decision.successRate).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Multi-step ⇒ compose
// ---------------------------------------------------------------------------

describe("runBuildLoop: compose", () => {
  it("returns `compose` when no single tool covers but a chain does", () => {
    const decision = runBuildLoop(PIPELINE_NEED, pipelineLibrary());

    expect(decision.action).toBe("compose");
    expect(isComposeDecision(decision)).toBe(true);
    if (decision.action === "compose") {
      const p = decision.proposal;
      expect(p.protocol).toBe(OMEGA_TOOL_COMPOSITION_PROTOCOL);
      // All three component tools are cited, in order.
      expect(p.componentToolIds).toEqual(["fetch_url", "parse_html", "summarize_json"]);
      expect(p.dataflow.length).toBe(3);
      // Fail-closed.
      expect(p.verified).toBe(false);
      expect(p.trusted).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Uncovered ⇒ forge
// ---------------------------------------------------------------------------

describe("runBuildLoop: forge", () => {
  it("returns `forge` when neither a single tool nor a composition covers the need", () => {
    const decision = runBuildLoop(UNCOVERED_NEED, pipelineLibrary());

    expect(decision.action).toBe("forge");
    expect(isForgeDecision(decision)).toBe(true);
    if (decision.action === "forge") {
      const p = decision.proposal;
      expect(p.protocol).toBe(OMEGA_TOOL_FORGE_PROTOCOL);
      // The gap's headline capability is the first required tag.
      expect(decision.gap.capability).toBe("transcribe_audio");
      expect(p.gap.capability).toBe("transcribe_audio");
      // The gap reason cites the uncovered need (deterministic default).
      expect(decision.gap.reason).toContain("transcribe_audio");
      // Fail-closed.
      expect(p.verified).toBe(false);
      expect(p.applied).toBe(false);
      expect(p.requiredVerificationSteps).toEqual([
        "sandbox_execution",
        "skill_artifact_verification"
      ]);
    }
  });

  it("forges from an EMPTY library (no tools at all ⇒ pure gap)", () => {
    const decision = runBuildLoop(SINGLE_NEED, createToolLibrary([]));
    expect(decision.action).toBe("forge");
    if (decision.action === "forge") {
      expect(decision.gap.capability).toBe("web_search");
    }
  });

  it("derives a gap capability from the description when there are no required tags", () => {
    const decision = runBuildLoop(
      { description: "Do something Brand New!", requiredCapabilityTags: [] },
      createToolLibrary([])
    );
    expect(decision.action).toBe("forge");
    if (decision.action === "forge") {
      // Slugified, deterministic.
      expect(decision.gap.capability).toBe("do_something_brand_new");
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Underperforming ⇒ improve
// ---------------------------------------------------------------------------

describe("runBuildLoop: improve", () => {
  it("returns `improve` when the covering tool is underperforming (low success rate, with evidence)", () => {
    const lib = searchLibrary();
    // 2 successes / 8 invocations ⇒ success rate 0.25, well below the 0.85 threshold.
    for (let i = 0; i < 2; i++) {
      learnToolUsage(lib, { toolId: "web_search", outcome: "success" });
    }
    for (let i = 0; i < 6; i++) {
      learnToolUsage(lib, { toolId: "web_search", outcome: "failure" });
    }

    const decision = runBuildLoop(SINGLE_NEED, lib);

    expect(decision.action).toBe("improve");
    expect(isImproveDecision(decision)).toBe(true);
    if (decision.action === "improve") {
      expect(decision.tool.id).toBe("web_search");
      expect(decision.observedSuccessRate).toBeCloseTo(0.25, 10);
      const p = decision.proposal;
      expect(p.protocol).toBe(OMEGA_TOOL_FORGE_PROTOCOL);
      expect(p.toolName).toBe("web_search");
      // The improvement carries a rollback ref + targets the failure mass.
      expect(p.rollbackRef).toBe("1.0.0");
      expect(p.proposedVersion).toBe("1.0.1");
      expect(p.targetedErrorPatterns).toContain("underperforming");
      // Fail-closed.
      expect(p.verified).toBe(false);
      expect(p.applied).toBe(false);
    }
  });

  it("does NOT improve a tool whose success rate sits exactly at the threshold boundary minus epsilon vs above", () => {
    // Above threshold ⇒ use; at/below ⇒ improve. Verify the boundary.
    const libAbove = searchLibrary();
    // 9/10 = 0.9 > 0.85 ⇒ use.
    for (let i = 0; i < 9; i++) learnToolUsage(libAbove, { toolId: "web_search", outcome: "success" });
    learnToolUsage(libAbove, { toolId: "web_search", outcome: "failure" });
    expect(runBuildLoop(SINGLE_NEED, libAbove).action).toBe("use");

    const libBelow = searchLibrary();
    // 8/10 = 0.8 <= 0.85 ⇒ improve.
    for (let i = 0; i < 8; i++) learnToolUsage(libBelow, { toolId: "web_search", outcome: "success" });
    for (let i = 0; i < 2; i++) learnToolUsage(libBelow, { toolId: "web_search", outcome: "failure" });
    expect(runBuildLoop(SINGLE_NEED, libBelow).action).toBe("improve");
  });

  it("honours a custom improvementThreshold", () => {
    const lib = searchLibrary();
    // 6/10 = 0.6.
    for (let i = 0; i < 6; i++) learnToolUsage(lib, { toolId: "web_search", outcome: "success" });
    for (let i = 0; i < 4; i++) learnToolUsage(lib, { toolId: "web_search", outcome: "failure" });

    // Threshold 0.5: 0.6 > 0.5 ⇒ use.
    expect(runBuildLoop(SINGLE_NEED, lib, { improvementThreshold: 0.5 }).action).toBe("use");
    // Threshold 0.7: 0.6 <= 0.7 ⇒ improve.
    expect(runBuildLoop(SINGLE_NEED, lib, { improvementThreshold: 0.7 }).action).toBe("improve");
  });
});

// ---------------------------------------------------------------------------
// 8. Evidence gate: no data ⇒ use, not improve
// ---------------------------------------------------------------------------

describe("runBuildLoop: evidence gate", () => {
  it("uses a covering tool with NO usage data (no evidence to call it underperforming)", () => {
    const decision = runBuildLoop(SINGLE_NEED, searchLibrary());
    expect(decision.action).toBe("use");
  });

  it("respects minObservedInvocations before routing to improve", () => {
    const lib = searchLibrary();
    // A single failure ⇒ 0/1 = 0.0, but only 1 observation.
    learnToolUsage(lib, { toolId: "web_search", outcome: "failure" });

    // Require >= 3 observations: 1 < 3 ⇒ insufficient evidence ⇒ use.
    expect(runBuildLoop(SINGLE_NEED, lib, { minObservedInvocations: 3 }).action).toBe("use");
    // Default minObservedInvocations is 1: 1 >= 1 ⇒ improve.
    expect(runBuildLoop(SINGLE_NEED, lib).action).toBe("improve");
  });
});

// ---------------------------------------------------------------------------
// 5. Deterministic
// ---------------------------------------------------------------------------

describe("runBuildLoop: determinism", () => {
  it("produces identical decisions for identical inputs (use)", () => {
    const a = runBuildLoop(SINGLE_NEED, searchLibrary());
    const b = runBuildLoop(SINGLE_NEED, searchLibrary());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("produces identical decisions for identical inputs (compose)", () => {
    const a = runBuildLoop(PIPELINE_NEED, pipelineLibrary());
    const b = runBuildLoop(PIPELINE_NEED, pipelineLibrary());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("produces identical decisions for identical inputs (forge)", () => {
    const a = runBuildLoop(UNCOVERED_NEED, pipelineLibrary());
    const b = runBuildLoop(UNCOVERED_NEED, pipelineLibrary());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("produces identical decisions for identical inputs (improve)", () => {
    const buildLib = (): ToolLibrary => {
      const lib = searchLibrary();
      for (let i = 0; i < 2; i++) learnToolUsage(lib, { toolId: "web_search", outcome: "success" });
      for (let i = 0; i < 6; i++) learnToolUsage(lib, { toolId: "web_search", outcome: "failure" });
      return lib;
    };
    const a = runBuildLoop(SINGLE_NEED, buildLib());
    const b = runBuildLoop(SINGLE_NEED, buildLib());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

// ---------------------------------------------------------------------------
// 7. Read-only over the library
// ---------------------------------------------------------------------------

describe("runBuildLoop: read-only", () => {
  it("never mutates the library (entry counts unchanged across all branches)", () => {
    const snapshot = (lib: ToolLibrary): string =>
      JSON.stringify(
        Array.from(lib.entries.values()).map((e) => ({
          id: e.descriptor.id,
          inv: e.invocationCount,
          succ: e.successCount,
          ewma: e.ewmaLatencyMs,
          ctx: e.successfulTaskContexts.length
        }))
      );

    const useLib = searchLibrary();
    const before = snapshot(useLib);
    runBuildLoop(SINGLE_NEED, useLib);
    expect(snapshot(useLib)).toBe(before);

    const compLib = pipelineLibrary();
    const beforeComp = snapshot(compLib);
    runBuildLoop(PIPELINE_NEED, compLib);
    expect(snapshot(compLib)).toBe(beforeComp);

    const forgeLib = pipelineLibrary();
    const beforeForge = snapshot(forgeLib);
    runBuildLoop(UNCOVERED_NEED, forgeLib);
    expect(snapshot(forgeLib)).toBe(beforeForge);

    const improveLib = searchLibrary();
    learnToolUsage(improveLib, { toolId: "web_search", outcome: "failure" });
    const beforeImprove = snapshot(improveLib);
    runBuildLoop(SINGLE_NEED, improveLib);
    expect(snapshot(improveLib)).toBe(beforeImprove);
  });
});

// ---------------------------------------------------------------------------
// 6. Fail-closed governance
// ---------------------------------------------------------------------------

describe("runBuildLoop: fail-closed governance", () => {
  it("every build outcome carries a verified:false proposal (never trusted/applied)", () => {
    // compose
    const comp = runBuildLoop(PIPELINE_NEED, pipelineLibrary());
    if (comp.action === "compose") {
      expect(comp.proposal.verified).toBe(false);
      expect(comp.proposal.trusted).toBe(false);
    } else {
      throw new Error("expected compose");
    }

    // forge
    const forge = runBuildLoop(UNCOVERED_NEED, pipelineLibrary());
    if (forge.action === "forge") {
      expect(forge.proposal.verified).toBe(false);
      expect(forge.proposal.applied).toBe(false);
    } else {
      throw new Error("expected forge");
    }

    // improve
    const lib = searchLibrary();
    for (let i = 0; i < 6; i++) learnToolUsage(lib, { toolId: "web_search", outcome: "failure" });
    const improve = runBuildLoop(SINGLE_NEED, lib);
    if (improve.action === "improve") {
      expect(improve.proposal.verified).toBe(false);
      expect(improve.proposal.applied).toBe(false);
    } else {
      throw new Error("expected improve");
    }
  });

  it("DEFAULT_IMPROVEMENT_THRESHOLD is 0.85", () => {
    expect(DEFAULT_IMPROVEMENT_THRESHOLD).toBe(0.85);
  });
});

// ---------------------------------------------------------------------------
// 9. Injected ports
// ---------------------------------------------------------------------------

describe("runBuildLoop: injected ports", () => {
  it("routes forge through an injected codegen port", () => {
    const codegenPort: ToolForgeCodegenPort = {
      generateImplementationRef: (gap) => `custom-forge:${gap.capability}`,
      generateImprovementRef: (stats) => `custom-improve:${stats.toolName}`
    };
    const decision = runBuildLoop(UNCOVERED_NEED, pipelineLibrary(), { codegenPort });
    if (decision.action === "forge") {
      expect(decision.proposal.implementationRef).toBe("custom-forge:transcribe_audio");
    } else {
      throw new Error("expected forge");
    }
  });

  it("routes improve through an injected codegen port", () => {
    const codegenPort: ToolForgeCodegenPort = {
      generateImplementationRef: (gap) => `custom-forge:${gap.capability}`,
      generateImprovementRef: (stats) => `custom-improve:${stats.toolName}`
    };
    const lib = searchLibrary();
    for (let i = 0; i < 6; i++) learnToolUsage(lib, { toolId: "web_search", outcome: "failure" });
    const decision = runBuildLoop(SINGLE_NEED, lib, { codegenPort });
    if (decision.action === "improve") {
      expect(decision.proposal.implementationRef).toBe("custom-improve:web_search");
    } else {
      throw new Error("expected improve");
    }
  });

  it("routes compose through an injected glue port", () => {
    const gluePort: CompositionGluePort = {
      generateGlueRef: (ids) => `custom-glue:${ids.join("|")}`
    };
    const decision = runBuildLoop(PIPELINE_NEED, pipelineLibrary(), {
      composeOptions: { gluePort }
    });
    if (decision.action === "compose") {
      expect(decision.proposal.implementationRef).toBe(
        "custom-glue:fetch_url|parse_html|summarize_json"
      );
    } else {
      throw new Error("expected compose");
    }
  });
});

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

describe("isBuildDecision", () => {
  it("accepts real decisions and rejects non-decisions", () => {
    const decision: BuildDecision = runBuildLoop(SINGLE_NEED, searchLibrary());
    expect(isBuildDecision(decision)).toBe(true);
    expect(isBuildDecision(null)).toBe(false);
    expect(isBuildDecision({})).toBe(false);
    expect(isBuildDecision({ protocol: OMEGA_BUILD_LOOP_PROTOCOL, action: "nope" })).toBe(false);
    expect(isBuildDecision([])).toBe(false);
  });
});
