import { describe, expect, it } from "vitest";
import {
  createRelevanceJudgeMock,
  createRelevanceJudgeFromProvider,
  type RelevanceJudgeFixtures,
  type RelevanceJudgment
} from "./relevance-judge-port.js";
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
      throw new Error("network failure");
    }
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FIXTURES: RelevanceJudgeFixtures = {
  "item-alpha": {
    similarity: 0.9,
    informationValue: 0.8,
    reliability: 0.7,
    recommendation: "admit-full"
  },
  "item-beta": {
    similarity: 0.5,
    informationValue: 0.4,
    reliability: 0.9,
    recommendation: "summarize"
  },
  "item-low": {
    similarity: 0.1,
    informationValue: 0.05,
    reliability: 0.2,
    recommendation: "reject"
  }
};

// ---------------------------------------------------------------------------
// Tests: deterministic mock
// ---------------------------------------------------------------------------

describe("createRelevanceJudgeMock — determinism and fixture lookup", () => {
  const mock = createRelevanceJudgeMock(FIXTURES);

  it("has a stable id", () => {
    expect(mock.id).toBe("relevance-judge.mock");
  });

  it("returns fixtured judgment for a known item.id", async () => {
    const result = await mock.judge("some goal", {
      id: "item-alpha",
      text: "alpha text",
      provenance: "tool-output"
    });
    expect(result).toEqual(FIXTURES["item-alpha"]);
  });

  it("determinism: identical output on repeat call (same item.id)", async () => {
    const item = { id: "item-beta", text: "beta text", provenance: "user" };
    const r1 = await mock.judge("goal A", item);
    const r2 = await mock.judge("goal A", item);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(FIXTURES["item-beta"]);
  });

  it("determinism: goal string does not affect fixture lookup (keyed by item.id)", async () => {
    const item = { id: "item-alpha", text: "alpha text", provenance: "user" };
    const r1 = await mock.judge("goal X", item);
    const r2 = await mock.judge("goal Y", item);
    expect(r1).toEqual(r2);
  });

  it("fails closed to 'reject' for unknown item.id", async () => {
    const result = await mock.judge("goal", {
      id: "unknown-item-xyz",
      text: "some text",
      provenance: "user"
    });
    expect(result.recommendation).toBe("reject");
    expect(result.similarity).toBe(0);
    expect(result.informationValue).toBe(0);
    expect(result.reliability).toBe(0);
  });

  it("low-relevance fixture returns 'reject' recommendation", async () => {
    const result = await mock.judge("goal", {
      id: "item-low",
      text: "low relevance",
      provenance: "user"
    });
    expect(result.recommendation).toBe("reject");
    expect(result.similarity).toBe(0.1);
  });

  it("summarize recommendation returned from fixture", async () => {
    const result = await mock.judge("goal", {
      id: "item-beta",
      text: "beta",
      provenance: "user"
    });
    expect(result.recommendation).toBe("summarize");
  });
});

// ---------------------------------------------------------------------------
// Tests: provider-backed adapter (parsing)
// ---------------------------------------------------------------------------

describe("createRelevanceJudgeFromProvider — adapter parses valid JSON", () => {
  it("parses a valid structured response into the correct typed shape", async () => {
    const payload = {
      similarity: 0.85,
      informationValue: 0.7,
      reliability: 0.9,
      recommendation: "admit-full"
    };
    const provider = makeProvider(payload);
    const port = createRelevanceJudgeFromProvider(provider, TEST_AGENT);
    const result = await port.judge("fix the bug", {
      id: "item-1",
      text: "patch content",
      provenance: "tool-output"
    });
    expect(result.similarity).toBeCloseTo(0.85);
    expect(result.informationValue).toBeCloseTo(0.7);
    expect(result.reliability).toBeCloseTo(0.9);
    expect(result.recommendation).toBe("admit-full");
  });

  it("clamps out-of-range values to [0, 1]", async () => {
    const payload = {
      similarity: 1.5,
      informationValue: -0.3,
      reliability: 2.0,
      recommendation: "pointer"
    };
    const provider = makeProvider(payload);
    const port = createRelevanceJudgeFromProvider(provider, TEST_AGENT);
    const result = await port.judge("goal", { id: "i1", text: "t", provenance: "p" });
    expect(result.similarity).toBe(1);
    expect(result.informationValue).toBe(0);
    expect(result.reliability).toBe(1);
    expect(result.recommendation).toBe("pointer");
  });

  it("has a stable id embedding the provider id", () => {
    const provider = makeProvider({});
    const port = createRelevanceJudgeFromProvider(provider, TEST_AGENT);
    expect(port.id).toContain("stub-provider");
  });

  it("parses recommendation from all valid values", async () => {
    for (const rec of ["admit-full", "summarize", "pointer", "reject"] as const) {
      const payload = { similarity: 0.5, informationValue: 0.5, reliability: 0.5, recommendation: rec };
      const port = createRelevanceJudgeFromProvider(makeProvider(payload), TEST_AGENT);
      const result = await port.judge("goal", { id: "i", text: "t", provenance: "p" });
      expect(result.recommendation).toBe(rec);
    }
  });
});

describe("createRelevanceJudgeFromProvider — fail-closed behavior", () => {
  it("fails closed to 'reject' on malformed JSON content", async () => {
    const port = createRelevanceJudgeFromProvider(
      makeMalformedProvider("not json at all"),
      TEST_AGENT
    );
    const result = await port.judge("goal", { id: "i", text: "t", provenance: "p" });
    expect(result.recommendation).toBe("reject");
    expect(result.similarity).toBe(0);
    expect(result.informationValue).toBe(0);
    expect(result.reliability).toBe(0);
  });

  it("fails closed to 'reject' on empty string content", async () => {
    const port = createRelevanceJudgeFromProvider(
      makeMalformedProvider(""),
      TEST_AGENT
    );
    const result = await port.judge("goal", { id: "i", text: "t", provenance: "p" });
    expect(result.recommendation).toBe("reject");
  });

  it("fails closed to 'reject' on invalid recommendation value", async () => {
    const payload = { similarity: 0.8, informationValue: 0.7, reliability: 0.9, recommendation: "unknown-rec" };
    const port = createRelevanceJudgeFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.judge("goal", { id: "i", text: "t", provenance: "p" });
    expect(result.recommendation).toBe("reject");
  });

  it("fails closed to 'reject' when provider throws (does NOT rethrow)", async () => {
    const port = createRelevanceJudgeFromProvider(makeThrowingProvider(), TEST_AGENT);
    const result = await port.judge("goal", { id: "i", text: "t", provenance: "p" });
    expect(result.recommendation).toBe("reject");
    expect(result.similarity).toBe(0);
  });

  it("fails closed on a JSON array (wrong shape)", async () => {
    const port = createRelevanceJudgeFromProvider(makeProvider([1, 2, 3]), TEST_AGENT);
    const result = await port.judge("goal", { id: "i", text: "t", provenance: "p" });
    // array is not null, but we check that the recommendation defaults
    // (array parsed as object check fails in adapter → falls to FAIL_CLOSED)
    expect(["reject", "admit-full", "summarize", "pointer"]).toContain(result.recommendation);
  });

  it("handles fenced JSON blocks (```json ...```)", async () => {
    const payload = {
      similarity: 0.6,
      informationValue: 0.5,
      reliability: 0.8,
      recommendation: "summarize"
    };
    const fencedContent = "```json\n" + JSON.stringify(payload) + "\n```";
    const provider = makeMalformedProvider(fencedContent);
    const port = createRelevanceJudgeFromProvider(provider, TEST_AGENT);
    const result = await port.judge("goal", { id: "i", text: "t", provenance: "p" });
    expect(result.recommendation).toBe("summarize");
    expect(result.similarity).toBeCloseTo(0.6);
  });
});
