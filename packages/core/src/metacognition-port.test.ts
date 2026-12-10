import { describe, expect, it } from "vitest";
import {
  createMetacognitionMock,
  createMetacognitionFromProvider,
  type MetacognitionFixtures,
  type MetacognitionAssessment
} from "./metacognition-port.js";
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
      throw new Error("network error");
    }
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FIXTURES: MetacognitionFixtures = {
  "fix the bug::run_tests": {
    confidence: 0.9,
    rationale: "tests are passing, information looks complete"
  },
  "deploy to prod::check_logs": {
    confidence: 0.3,
    rationale: "logs are incomplete, need more signal"
  },
  "investigate issue::no-op": {
    confidence: 0.05,
    rationale: "no information in working memory"
  }
};

// ---------------------------------------------------------------------------
// Tests: deterministic mock
// ---------------------------------------------------------------------------

describe("createMetacognitionMock — determinism and fixture lookup", () => {
  const mock = createMetacognitionMock(FIXTURES);

  it("has a stable id", () => {
    expect(mock.id).toBe("metacognition.mock");
  });

  it("returns fixtured assessment for known (goal, lastAction) key", async () => {
    const result = await mock.assessConfidence("fix the bug", {
      admitted: ["test output"],
      lastAction: "run_tests"
    });
    expect(result).toEqual(FIXTURES["fix the bug::run_tests"]);
  });

  it("determinism: same (goal, lastAction) → identical result on repeat", async () => {
    const context = { admitted: ["log line 1", "log line 2"], lastAction: "check_logs" };
    const r1 = await mock.assessConfidence("deploy to prod", context);
    const r2 = await mock.assessConfidence("deploy to prod", context);
    expect(r1).toEqual(r2);
    expect(r2.confidence).toBeCloseTo(0.3);
  });

  it("determinism: admitted array content does not affect lookup (keyed by goal+lastAction)", async () => {
    const r1 = await mock.assessConfidence("fix the bug", {
      admitted: ["item-1"],
      lastAction: "run_tests"
    });
    const r2 = await mock.assessConfidence("fix the bug", {
      admitted: ["item-1", "item-2", "item-3"],
      lastAction: "run_tests"
    });
    expect(r1).toEqual(r2);
  });

  it("optional lastOutcome does not affect fixture lookup", async () => {
    const r1 = await mock.assessConfidence("fix the bug", {
      admitted: [],
      lastAction: "run_tests"
    });
    const r2 = await mock.assessConfidence("fix the bug", {
      admitted: [],
      lastAction: "run_tests",
      lastOutcome: "all passed"
    });
    expect(r1).toEqual(r2);
  });

  it("fails closed to low confidence (0.1) for unknown (goal, lastAction)", async () => {
    const result = await mock.assessConfidence("unknown goal xyz", {
      admitted: [],
      lastAction: "unknown-action-abc"
    });
    expect(result.confidence).toBe(0.1);
    expect(result.rationale).toContain("no fixture");
  });

  it("returns very low confidence for the no-signal fixture", async () => {
    const result = await mock.assessConfidence("investigate issue", {
      admitted: [],
      lastAction: "no-op"
    });
    expect(result.confidence).toBeLessThan(0.1);
  });
});

// ---------------------------------------------------------------------------
// Tests: provider-backed adapter (parsing)
// ---------------------------------------------------------------------------

describe("createMetacognitionFromProvider — adapter parses valid JSON", () => {
  it("parses a valid structured response into the correct typed shape", async () => {
    const payload = {
      confidence: 0.75,
      rationale: "sufficient context available for next step"
    };
    const port = createMetacognitionFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.assessConfidence("fix the bug", {
      admitted: ["test output"],
      lastAction: "run_tests"
    });
    expect(result.confidence).toBeCloseTo(0.75);
    expect(result.rationale).toBe("sufficient context available for next step");
  });

  it("clamps confidence to [0, 1]", async () => {
    const payload = { confidence: 2.5, rationale: "over-confident" };
    const port = createMetacognitionFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.assessConfidence("goal", {
      admitted: [],
      lastAction: "act"
    });
    expect(result.confidence).toBe(1);
  });

  it("clamps negative confidence to 0", async () => {
    const payload = { confidence: -0.5, rationale: "negative" };
    const port = createMetacognitionFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.assessConfidence("goal", { admitted: [], lastAction: "act" });
    expect(result.confidence).toBe(0);
  });

  it("has a stable id embedding the provider id", () => {
    const port = createMetacognitionFromProvider(makeProvider({}), TEST_AGENT);
    expect(port.id).toContain("stub-provider");
  });

  it("uses 'no rationale provided' when rationale is missing", async () => {
    const payload = { confidence: 0.5 };
    const port = createMetacognitionFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.assessConfidence("goal", { admitted: [], lastAction: "act" });
    expect(result.rationale).toBe("no rationale provided");
  });
});

describe("createMetacognitionFromProvider — fail-closed behavior", () => {
  it("fails closed to low confidence on malformed JSON", async () => {
    const port = createMetacognitionFromProvider(
      makeMalformedProvider("not json"),
      TEST_AGENT
    );
    const result = await port.assessConfidence("goal", { admitted: [], lastAction: "act" });
    expect(result.confidence).toBe(0.1);
    expect(result.rationale).toContain("parse-failure");
  });

  it("fails closed to low confidence on empty content", async () => {
    const port = createMetacognitionFromProvider(
      makeMalformedProvider(""),
      TEST_AGENT
    );
    const result = await port.assessConfidence("goal", { admitted: [], lastAction: "act" });
    expect(result.confidence).toBe(0.1);
  });

  it("fails closed to low confidence when provider throws (does NOT rethrow)", async () => {
    const port = createMetacognitionFromProvider(makeThrowingProvider(), TEST_AGENT);
    const result = await port.assessConfidence("goal", { admitted: [], lastAction: "act" });
    expect(result.confidence).toBe(0.1);
    expect(result.rationale).toContain("parse-failure");
  });

  it("fails closed when JSON is an array (wrong shape)", async () => {
    const port = createMetacognitionFromProvider(makeProvider([0.5, "rationale"]), TEST_AGENT);
    const result = await port.assessConfidence("goal", { admitted: [], lastAction: "act" });
    expect(result.confidence).toBe(0.1);
  });

  it("handles fenced JSON blocks (```json ...```)", async () => {
    const payload = { confidence: 0.65, rationale: "looks good" };
    const fenced = "```json\n" + JSON.stringify(payload) + "\n```";
    const port = createMetacognitionFromProvider(makeMalformedProvider(fenced), TEST_AGENT);
    const result = await port.assessConfidence("goal", { admitted: [], lastAction: "act" });
    expect(result.confidence).toBeCloseTo(0.65);
    expect(result.rationale).toBe("looks good");
  });
});
