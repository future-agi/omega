import { describe, expect, it } from "vitest";
import {
  createBriefSynthesizerMock,
  createBriefSynthesizerFromProvider,
  type BriefSynthesizerFixtures,
  type SynthesizedBrief
} from "./brief-synthesizer-port.js";
import type { ModelProvider, ModelRequest, ModelResponse, AgentSpec } from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_AGENT: AgentSpec = {
  id: "test-agent",
  name: "Test Agent",
  instructions: "test",
  model: "test-model"
};

function makeProvider(contentJson: unknown): ModelProvider {
  return {
    id: "stub-provider",
    supports: ["text"] as const,
    async generate(_req: ModelRequest): Promise<ModelResponse> {
      return { content: JSON.stringify(contentJson) };
    }
  };
}

function makeMalformedProvider(content: string): ModelProvider {
  return {
    id: "stub-provider-bad",
    supports: ["text"] as const,
    async generate(_req: ModelRequest): Promise<ModelResponse> {
      return { content };
    }
  };
}

function makeThrowingProvider(): ModelProvider {
  return {
    id: "stub-provider-throw",
    supports: ["text"] as const,
    async generate(_req: ModelRequest): Promise<ModelResponse> {
      throw new Error("service unavailable");
    }
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FIXTURES: BriefSynthesizerFixtures = {
  "fix the segfault::repeated failed attempts at direct memory manipulation": {
    keyFacts: [
      "segfault occurs at line 42 of buffer.c",
      "stack trace points to use-after-free in cleanup()",
      "valgrind confirms double-free pattern"
    ],
    lessonsLearned: [
      "direct pointer arithmetic in cleanup() is error-prone",
      "previous fix attempts introduced new leaks"
    ],
    frameShift: "Use RAII wrappers (std::unique_ptr) instead of manual free() calls to eliminate the use-after-free class"
  },
  "deploy to staging::deployment keeps timing out at database migration step": {
    keyFacts: [
      "target: staging environment",
      "migration step times out after 30s",
      "previous 3 attempts failed at the same migration"
    ],
    lessonsLearned: [
      "large table migrations need a background job approach, not inline DDL"
    ],
    frameShift: "Run the migration as a background job with pg_repack instead of ALTER TABLE to avoid table locks"
  }
};

// ---------------------------------------------------------------------------
// Tests: deterministic mock
// ---------------------------------------------------------------------------

describe("createBriefSynthesizerMock — determinism and fixture lookup", () => {
  const mock = createBriefSynthesizerMock(FIXTURES);

  it("has a stable id", () => {
    expect(mock.id).toBe("brief-synthesizer.mock");
  });

  it("returns fixtured brief for known (goal, stuckReason) key", async () => {
    const result = await mock.synthesize({
      goal: "fix the segfault",
      lessons: ["prior lesson"],
      stuckReason: "repeated failed attempts at direct memory manipulation",
      compactionSummary: "tried three times, all failed"
    });
    expect(result).toEqual(FIXTURES["fix the segfault::repeated failed attempts at direct memory manipulation"]);
  });

  it("determinism: same (goal, stuckReason) → identical brief on repeat", async () => {
    const input = {
      goal: "deploy to staging",
      lessons: ["lesson A"],
      stuckReason: "deployment keeps timing out at database migration step",
      compactionSummary: "migration failed 3 times"
    };
    const r1 = await mock.synthesize(input);
    const r2 = await mock.synthesize(input);
    expect(r1).toEqual(r2);
    expect(r1.frameShift).toContain("pg_repack");
  });

  it("lessons and compactionSummary do not affect fixture lookup (keyed by goal+stuckReason)", async () => {
    const base = {
      goal: "fix the segfault",
      stuckReason: "repeated failed attempts at direct memory manipulation"
    };
    const r1 = await mock.synthesize({ ...base, lessons: ["L1"], compactionSummary: "summary A" });
    const r2 = await mock.synthesize({ ...base, lessons: ["L1", "L2", "L3"], compactionSummary: "summary B" });
    expect(r1).toEqual(r2);
  });

  it("fails closed to minimal brief for unknown (goal, stuckReason)", async () => {
    const result = await mock.synthesize({
      goal: "unknown goal xyz",
      lessons: ["lesson 1", "lesson 2"],
      stuckReason: "unknown reason abc",
      compactionSummary: ""
    });
    expect(result.keyFacts).toContain("goal: unknown goal xyz");
    expect(result.lessonsLearned.length).toBeLessThanOrEqual(3);
    expect(result.frameShift).toContain("stuck");
  });

  it("preserves up to 3 lessons in the fail-closed default", async () => {
    const lessons = ["L1", "L2", "L3", "L4", "L5"];
    const result = await mock.synthesize({
      goal: "novel goal",
      lessons,
      stuckReason: "novel reason",
      compactionSummary: ""
    });
    expect(result.lessonsLearned.length).toBeLessThanOrEqual(3);
  });

  it("brief has keyFacts, lessonsLearned, frameShift (correct shape)", async () => {
    const result = await mock.synthesize({
      goal: "fix the segfault",
      lessons: [],
      stuckReason: "repeated failed attempts at direct memory manipulation",
      compactionSummary: "tried three times"
    });
    expect(Array.isArray(result.keyFacts)).toBe(true);
    expect(Array.isArray(result.lessonsLearned)).toBe(true);
    expect(typeof result.frameShift).toBe("string");
    expect(result.frameShift.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Tests: provider-backed adapter (parsing)
// ---------------------------------------------------------------------------

describe("createBriefSynthesizerFromProvider — adapter parses valid JSON", () => {
  it("parses a valid structured response into the correct typed shape", async () => {
    const payload = {
      keyFacts: ["fact A", "fact B"],
      lessonsLearned: ["lesson 1"],
      frameShift: "Try a completely different approach using X"
    };
    const port = createBriefSynthesizerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.synthesize({
      goal: "fix deploy",
      lessons: ["prior lesson"],
      stuckReason: "timing out",
      compactionSummary: "3 failed attempts"
    });
    expect(result.keyFacts).toEqual(["fact A", "fact B"]);
    expect(result.lessonsLearned).toEqual(["lesson 1"]);
    expect(result.frameShift).toBe("Try a completely different approach using X");
  });

  it("has a stable id embedding the provider id", () => {
    const port = createBriefSynthesizerFromProvider(makeProvider({}), TEST_AGENT);
    expect(port.id).toContain("stub-provider");
  });

  it("uses default frameShift when missing from response", async () => {
    const payload = { keyFacts: ["fact"], lessonsLearned: [] };
    const port = createBriefSynthesizerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.synthesize({
      goal: "goal",
      lessons: [],
      stuckReason: "reason",
      compactionSummary: ""
    });
    expect(result.frameShift).toContain("retry");
  });

  it("handles empty lessonsLearned array in response", async () => {
    const payload = {
      keyFacts: ["key fact"],
      lessonsLearned: [],
      frameShift: "different approach"
    };
    const port = createBriefSynthesizerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.synthesize({ goal: "g", lessons: [], stuckReason: "r", compactionSummary: "" });
    expect(result.lessonsLearned).toEqual([]);
    expect(result.keyFacts).toContain("key fact");
  });
});

describe("createBriefSynthesizerFromProvider — fail-closed behavior", () => {
  it("fails closed on malformed JSON", async () => {
    const port = createBriefSynthesizerFromProvider(
      makeMalformedProvider("not json"),
      TEST_AGENT
    );
    const result = await port.synthesize({
      goal: "my goal",
      lessons: ["L1"],
      stuckReason: "reason",
      compactionSummary: ""
    });
    expect(result.keyFacts).toContain("goal: my goal");
    expect(result.lessonsLearned).toContain("L1");
    expect(result.frameShift).toContain("retry");
  });

  it("fails closed on empty string content", async () => {
    const port = createBriefSynthesizerFromProvider(
      makeMalformedProvider(""),
      TEST_AGENT
    );
    const result = await port.synthesize({ goal: "g", lessons: [], stuckReason: "r", compactionSummary: "" });
    expect(result.keyFacts.length).toBeGreaterThan(0);
    expect(typeof result.frameShift).toBe("string");
  });

  it("fails closed when provider throws (does NOT rethrow)", async () => {
    const port = createBriefSynthesizerFromProvider(makeThrowingProvider(), TEST_AGENT);
    const result = await port.synthesize({
      goal: "deploy to prod",
      lessons: ["L1", "L2"],
      stuckReason: "timeout",
      compactionSummary: ""
    });
    expect(result.keyFacts).toContain("goal: deploy to prod");
    expect(typeof result.frameShift).toBe("string");
  });

  it("fails closed on a JSON array (wrong shape)", async () => {
    const port = createBriefSynthesizerFromProvider(
      makeProvider(["fact A", "lesson B"]),
      TEST_AGENT
    );
    const result = await port.synthesize({ goal: "g", lessons: [], stuckReason: "r", compactionSummary: "" });
    expect(result.keyFacts.length).toBeGreaterThan(0);
  });

  it("fails closed when keyFacts is missing (empty array after filter)", async () => {
    const payload = {
      // no keyFacts field
      lessonsLearned: ["lesson"],
      frameShift: "try again differently"
    };
    const port = createBriefSynthesizerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.synthesize({ goal: "my goal", lessons: ["L1"], stuckReason: "r", compactionSummary: "" });
    // Should fail-closed: keyFacts was empty → fallback
    expect(result.keyFacts).toContain("goal: my goal");
  });

  it("handles fenced JSON blocks (```json ...```)", async () => {
    const payload = {
      keyFacts: ["use RAII"],
      lessonsLearned: ["manual free is error-prone"],
      frameShift: "Rewrite using smart pointers"
    };
    const fenced = "```json\n" + JSON.stringify(payload) + "\n```";
    const port = createBriefSynthesizerFromProvider(makeMalformedProvider(fenced), TEST_AGENT);
    const result = await port.synthesize({ goal: "g", lessons: [], stuckReason: "r", compactionSummary: "" });
    expect(result.keyFacts).toContain("use RAII");
    expect(result.frameShift).toBe("Rewrite using smart pointers");
  });
});
