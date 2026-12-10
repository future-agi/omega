import { describe, expect, it } from "vitest";
import {
  createChunkerMock,
  createChunkerFromProvider,
  chunkerFixtureKey,
  type ChunkerFixtures,
  type RecodeChunk
} from "./chunker-port.js";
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
      throw new Error("timeout");
    }
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ITEM_A = { id: "msg-1", text: "The deployment failed due to a missing environment variable. We need to set DATABASE_URL." };
const ITEM_B = { id: "msg-2", text: "The rollback was successful. The previous version is now live." };
const ITEM_C = { id: "msg-3", text: "Tests are passing in the CI environment." };

const KEY_AB = chunkerFixtureKey([ITEM_A, ITEM_B]);
const KEY_ABC = chunkerFixtureKey([ITEM_A, ITEM_B, ITEM_C]);

const FIXTURES: ChunkerFixtures = {
  [KEY_AB]: {
    chunk: "deploy failed (missing DATABASE_URL); rollback succeeded → prev version live",
    coversIds: ["msg-1", "msg-2"],
    estTokens: 18
  },
  [KEY_ABC]: {
    chunk: "deploy failed (missing DATABASE_URL); rollback succeeded; CI green",
    coversIds: ["msg-1", "msg-2", "msg-3"],
    estTokens: 15
  }
};

// ---------------------------------------------------------------------------
// Tests: deterministic mock
// ---------------------------------------------------------------------------

describe("createChunkerMock — determinism and fixture lookup", () => {
  const mock = createChunkerMock(FIXTURES);

  it("has a stable id", () => {
    expect(mock.id).toBe("chunker.mock");
  });

  it("returns fixtured chunk for known item id set", async () => {
    const result = await mock.recode([ITEM_A, ITEM_B], "fix deploy", 200);
    expect(result).toEqual(FIXTURES[KEY_AB]);
  });

  it("determinism: same item ids → identical chunk on repeat", async () => {
    const r1 = await mock.recode([ITEM_A, ITEM_B], "goal A", 100);
    const r2 = await mock.recode([ITEM_A, ITEM_B], "goal A", 100);
    expect(r1).toEqual(r2);
    expect(r1.chunk).toContain("DATABASE_URL");
  });

  it("fixture key is order-independent", async () => {
    const r1 = await mock.recode([ITEM_A, ITEM_B], "goal", 200);
    const r2 = await mock.recode([ITEM_B, ITEM_A], "goal", 200);
    expect(r1).toEqual(r2);
  });

  it("goal and maxTokens do not affect fixture lookup (keyed by item ids)", async () => {
    const r1 = await mock.recode([ITEM_A, ITEM_B], "goal X", 100);
    const r2 = await mock.recode([ITEM_A, ITEM_B], "goal Y", 500);
    expect(r1).toEqual(r2);
  });

  it("falls back to first-sentences concatenation for unknown item set", async () => {
    const unknown = { id: "msg-unknown", text: "Some text. And more." };
    const result = await mock.recode([unknown], "goal", 200);
    expect(result.chunk.length).toBeGreaterThan(0);
    expect(result.coversIds).toContain("msg-unknown");
    expect(result.estTokens).toBeGreaterThan(0);
  });

  it("chunkerFixtureKey is deterministic and order-independent", () => {
    const k1 = chunkerFixtureKey([ITEM_A, ITEM_B]);
    const k2 = chunkerFixtureKey([ITEM_B, ITEM_A]);
    expect(k1).toBe(k2);
    expect(k1).toContain("msg-1");
    expect(k1).toContain("msg-2");
  });

  it("fallback chunk uses first sentences (max 80 chars each)", async () => {
    const longItem = {
      id: "msg-long",
      text: "A".repeat(200) + ". B".repeat(50) + "."
    };
    const result = await mock.recode([longItem], "goal", 200);
    expect(result.chunk.length).toBeLessThanOrEqual(90); // 80 chars + separator overhead
  });
});

// ---------------------------------------------------------------------------
// Tests: provider-backed adapter (parsing)
// ---------------------------------------------------------------------------

describe("createChunkerFromProvider — adapter parses valid JSON", () => {
  it("parses a valid response into the correct typed shape", async () => {
    const payload = {
      chunk: "deploy failed; rollback ok",
      coversIds: ["msg-1", "msg-2"],
      estTokens: 7
    };
    const port = createChunkerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.recode([ITEM_A, ITEM_B], "fix deploy", 200);
    expect(result.chunk).toBe("deploy failed; rollback ok");
    expect(result.coversIds).toEqual(["msg-1", "msg-2"]);
    expect(result.estTokens).toBe(7);
  });

  it("has a stable id embedding the provider id", () => {
    const port = createChunkerFromProvider(makeProvider({}), TEST_AGENT);
    expect(port.id).toContain("stub-provider");
  });

  it("falls back to all item ids when coversIds is missing from response", async () => {
    const payload = { chunk: "dense summary", estTokens: 3 };
    const port = createChunkerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.recode([ITEM_A, ITEM_B], "goal", 200);
    expect(result.coversIds).toContain("msg-1");
    expect(result.coversIds).toContain("msg-2");
  });

  it("estimates tokens from chunk length when estTokens is missing", async () => {
    const chunk = "A ".repeat(40); // 80 chars ≈ 20 tokens
    const payload = { chunk, coversIds: ["msg-1"] };
    const port = createChunkerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.recode([ITEM_A], "goal", 200);
    expect(result.estTokens).toBeGreaterThan(0);
  });

  it("rounds and clamps estTokens to at least 1", async () => {
    const payload = { chunk: "x", coversIds: ["msg-1"], estTokens: 0.3 };
    const port = createChunkerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.recode([ITEM_A], "goal", 200);
    expect(result.estTokens).toBeGreaterThanOrEqual(1);
  });
});

describe("createChunkerFromProvider — fail-closed behavior", () => {
  it("fails closed (first-sentence fallback) on malformed JSON", async () => {
    const port = createChunkerFromProvider(
      makeMalformedProvider("not json"),
      TEST_AGENT
    );
    const result = await port.recode([ITEM_A], "goal", 200);
    expect(result.chunk.length).toBeGreaterThan(0);
    expect(result.coversIds).toContain("msg-1");
    expect(result.estTokens).toBeGreaterThan(0);
  });

  it("fails closed on empty string content", async () => {
    const port = createChunkerFromProvider(
      makeMalformedProvider(""),
      TEST_AGENT
    );
    const result = await port.recode([ITEM_A], "goal", 200);
    // fallback produces a non-empty chunk from the item text
    expect(result.chunk).not.toBe("");
  });

  it("fails closed when provider throws (does NOT rethrow)", async () => {
    const port = createChunkerFromProvider(makeThrowingProvider(), TEST_AGENT);
    const result = await port.recode([ITEM_A, ITEM_B], "goal", 200);
    expect(result.coversIds).toContain("msg-1");
    expect(result.coversIds).toContain("msg-2");
    // Should not throw
  });

  it("fails closed on a JSON array (wrong shape)", async () => {
    const port = createChunkerFromProvider(makeProvider(["a", "b"]), TEST_AGENT);
    const result = await port.recode([ITEM_A], "goal", 200);
    expect(result.coversIds).toContain("msg-1");
  });

  it("fails closed on missing chunk field", async () => {
    const payload = { coversIds: ["msg-1"], estTokens: 5 }; // no chunk field
    const port = createChunkerFromProvider(makeProvider(payload), TEST_AGENT);
    const result = await port.recode([ITEM_A], "goal", 200);
    // fallback chunk from item text
    expect(result.chunk.length).toBeGreaterThan(0);
  });

  it("handles fenced JSON blocks (```json ...```)", async () => {
    const payload = {
      chunk: "deploy failed; CI green",
      coversIds: ["msg-1", "msg-3"],
      estTokens: 6
    };
    const fenced = "```json\n" + JSON.stringify(payload) + "\n```";
    const port = createChunkerFromProvider(makeMalformedProvider(fenced), TEST_AGENT);
    const result = await port.recode([ITEM_A, ITEM_C], "goal", 200);
    expect(result.chunk).toBe("deploy failed; CI green");
    expect(result.estTokens).toBe(6);
  });
});
