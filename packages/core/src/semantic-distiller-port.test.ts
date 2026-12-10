import { describe, expect, it } from "vitest";
import {
  createSemanticDistillerMock,
  createSemanticDistillerFromProvider,
  distillerFixtureKey,
  type SemanticDistillerFixtures,
  type DistilledLesson
} from "./semantic-distiller-port.js";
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
      throw new Error("connection refused");
    }
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const EPS_A = { id: "ep-1", content: "cmd mkdir failed: permission denied" };
const EPS_B = { id: "ep-2", content: "cmd rm failed: directory not empty" };
const EPS_C = { id: "ep-3", content: "git push rejected: no upstream set" };

const KEY_AB = distillerFixtureKey([EPS_A, EPS_B]);
const KEY_C  = distillerFixtureKey([EPS_C]);

const FIXTURES: SemanticDistillerFixtures = {
  [KEY_AB]: [
    {
      lesson: "filesystem operations require elevated permissions and empty directories",
      sourceIds: ["ep-1", "ep-2"],
      importance: 0.85
    }
  ],
  [KEY_C]: [
    {
      lesson: "always set upstream before pushing a new branch",
      sourceIds: ["ep-3"],
      importance: 0.7
    }
  ]
};

// ---------------------------------------------------------------------------
// Tests: deterministic mock
// ---------------------------------------------------------------------------

describe("createSemanticDistillerMock — determinism and fixture lookup", () => {
  const mock = createSemanticDistillerMock(FIXTURES);

  it("has a stable id", () => {
    expect(mock.id).toBe("semantic-distiller.mock");
  });

  it("returns fixtured lesson for a known episode set", async () => {
    const result = await mock.distill([EPS_A, EPS_B], "fix deploy issue");
    expect(result).toEqual(FIXTURES[KEY_AB]);
  });

  it("determinism: same episode ids → identical lessons on repeat", async () => {
    const r1 = await mock.distill([EPS_A, EPS_B], "goal A");
    const r2 = await mock.distill([EPS_A, EPS_B], "goal B");
    expect(r1).toEqual(r2);
  });

  it("fixture key is order-independent (sorted ids)", async () => {
    const r1 = await mock.distill([EPS_A, EPS_B], "goal");
    const r2 = await mock.distill([EPS_B, EPS_A], "goal");
    expect(r1).toEqual(r2);
  });

  it("goal string does not affect fixture lookup (keyed by episode ids)", async () => {
    const r1 = await mock.distill([EPS_C], "goal X");
    const r2 = await mock.distill([EPS_C], "goal Y");
    expect(r1).toEqual(r2);
    expect(r1[0]?.lesson).toContain("upstream");
  });

  it("fails closed to a generic lesson for unknown episode cluster", async () => {
    const unknown = { id: "ep-unknown", content: "some episode" };
    const result = await mock.distill([unknown], "goal");
    expect(result.length).toBe(1);
    expect(result[0]?.lesson).toContain("mock");
    expect(result[0]?.importance).toBe(0.1);
    expect(result[0]?.sourceIds).toContain("ep-unknown");
  });

  it("distillerFixtureKey is deterministic and order-independent", () => {
    const k1 = distillerFixtureKey([EPS_A, EPS_B]);
    const k2 = distillerFixtureKey([EPS_B, EPS_A]);
    expect(k1).toBe(k2);
    expect(k1).toContain("ep-1");
    expect(k1).toContain("ep-2");
  });
});

// ---------------------------------------------------------------------------
// Tests: provider-backed adapter (parsing)
// ---------------------------------------------------------------------------

describe("createSemanticDistillerFromProvider — adapter parses valid JSON", () => {
  it("parses a valid lesson array into the correct typed shape", async () => {
    const payload = [
      {
        lesson: "use sudo for filesystem operations",
        sourceIds: ["ep-1"],
        importance: 0.9
      }
    ];
    const port = createSemanticDistillerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.distill([EPS_A], "fix deploy issue");
    expect(result.length).toBe(1);
    expect(result[0]?.lesson).toBe("use sudo for filesystem operations");
    expect(result[0]?.sourceIds).toContain("ep-1");
    expect(result[0]?.importance).toBeCloseTo(0.9);
  });

  it("parses multiple lessons from a multi-lesson response", async () => {
    const payload = [
      { lesson: "lesson A", sourceIds: ["ep-1"], importance: 0.8 },
      { lesson: "lesson B", sourceIds: ["ep-2"], importance: 0.6 }
    ];
    const port = createSemanticDistillerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.distill([EPS_A, EPS_B], "goal");
    expect(result.length).toBe(2);
    expect(result.map((r) => r.lesson)).toEqual(["lesson A", "lesson B"]);
  });

  it("clamps importance to [0, 1]", async () => {
    const payload = [{ lesson: "learn this", sourceIds: ["ep-1"], importance: 1.8 }];
    const port = createSemanticDistillerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.distill([EPS_A], "goal");
    expect(result[0]?.importance).toBe(1);
  });

  it("has a stable id embedding the provider id", () => {
    const port = createSemanticDistillerFromProvider(makeProvider([]), TEST_AGENT);
    expect(port.id).toContain("stub-provider");
  });

  it("falls back to all episode ids when sourceIds is missing", async () => {
    const payload = [{ lesson: "a lesson", importance: 0.5 }];
    const port = createSemanticDistillerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.distill([EPS_A, EPS_B], "goal");
    expect(result[0]?.sourceIds).toContain("ep-1");
    expect(result[0]?.sourceIds).toContain("ep-2");
  });
});

describe("createSemanticDistillerFromProvider — fail-closed behavior", () => {
  it("fails closed on malformed JSON (not JSON at all)", async () => {
    const port = createSemanticDistillerFromProvider(
      makeMalformedProvider("not json"),
      TEST_AGENT
    );
    const result = await port.distill([EPS_A], "goal");
    expect(result.length).toBe(1);
    expect(result[0]?.lesson).toContain("consolidation-failed");
    expect(result[0]?.importance).toBe(0);
    expect(result[0]?.sourceIds).toContain("ep-1");
  });

  it("fails closed on empty string content", async () => {
    const port = createSemanticDistillerFromProvider(
      makeMalformedProvider(""),
      TEST_AGENT
    );
    const result = await port.distill([EPS_A], "goal");
    expect(result[0]?.lesson).toContain("consolidation-failed");
  });

  it("fails closed on an empty JSON array", async () => {
    const port = createSemanticDistillerFromProvider(makeProvider([]), TEST_AGENT);
    const result = await port.distill([EPS_A], "goal");
    expect(result[0]?.lesson).toContain("consolidation-failed");
  });

  it("fails closed when provider throws (does NOT rethrow)", async () => {
    const port = createSemanticDistillerFromProvider(makeThrowingProvider(), TEST_AGENT);
    const result = await port.distill([EPS_A], "goal");
    expect(result[0]?.lesson).toContain("consolidation-failed");
    expect(result[0]?.sourceIds).toContain("ep-1");
  });

  it("fails closed on a JSON object (wrong shape — expected array)", async () => {
    const port = createSemanticDistillerFromProvider(
      makeProvider({ lesson: "single object", importance: 0.5 }),
      TEST_AGENT
    );
    const result = await port.distill([EPS_A], "goal");
    // non-array → fallback
    expect(result[0]?.lesson).toContain("consolidation-failed");
  });

  it("handles fenced JSON blocks (```json ...```)", async () => {
    const payload = [{ lesson: "set upstream", sourceIds: ["ep-3"], importance: 0.7 }];
    const fenced = "```json\n" + JSON.stringify(payload) + "\n```";
    const port = createSemanticDistillerFromProvider(
      makeMalformedProvider(fenced),
      TEST_AGENT
    );
    const result = await port.distill([EPS_C], "goal");
    expect(result[0]?.lesson).toBe("set upstream");
  });
});
