import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, assembleContextPack, type AgentSpec, type MemoryQuery } from "./index.js";

// Synthetic fixture: two topic-free source streams stored in one runtime session by one agent.
const recap = "What did we talk about?";
const sessionId = "today";
const userId = "pat";

async function fixture(agentId: string) {
  const memory = new InMemoryMemoryStore();
  const turns: Array<[string, number, string]> = [
    ["morning", 0, "Cedar hull caulking finished."], ["morning", 1, "Rigging tension stabilized."],
    ["evening", 0, "Porcelain firing succeeded."], ["evening", 1, "Cobalt glaze vitrified."]
  ];
  for (const [stream, turnIndex, content] of turns) {
    const role = turnIndex === 0 ? "user" : "assistant";
    await memory.put({
      scope: "session", kind: "episodic", agentId, sessionId, ownerId: userId, importance: 0.3, tags: ["chat"], content,
      metadata: {
        source: { version: "conversation-raw/v1", conversationId: `c-${stream}`, sessionId: stream, turnIndex, turnId: `${stream}:${turnIndex}`,
          speaker: role, role, timestamp: `2026-01-${stream === "morning" ? "02" : "09"}T10:0${turnIndex}:00.000Z`,
          coordinateSystem: "stored-record", originalSpan: { start: 0, end: content.length }, participants: [] }
      }
    });
  }
  return memory;
}

function assemble(memory: InMemoryMemoryStore, retrieval?: object, handoffFrom?: string[], input = recap) {
  const agent: AgentSpec = { id: "back", name: "Back", instructions: "Use citations.", model: "echo",
    memory: { enabled: true, scopes: ["session"], contextBudget: 1800, ...(retrieval === undefined ? {} : { retrieval }) } };
  return assembleContextPack({ memory, agent,
    input: { input, userId, ...(handoffFrom === undefined ? {} : { metadata: { handoffFrom } }) },
    context: { runId: "run", traceId: "trace", sessionId, agent } });
}

const retrievalOf = (search: { mock: { calls: Array<[MemoryQuery, ...unknown[]]> } }, index: number) =>
  search.mock.calls[index]?.[0].retrieval as Record<string, unknown> | undefined;

describe("session summaries on the handoff upstream search", () => {
  it("default ON supplements a topic-free recap from the upstream agent's session records", async () => {
    const memory = await fixture("front");
    const search = vi.spyOn(memory, "search");
    const pack = await assemble(memory, undefined, ["front"]);
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1]?.[0].agentId).toBe("front");
    expect(retrievalOf(search, 1)).toMatchObject({ mode: "hybrid", episodicContext: true, sessionSummaries: true });
    expect(pack.entries.length).toBeGreaterThan(0);
    expect(new Set(pack.entries.map(entry => entry.record.agentId))).toEqual(new Set(["front"]));
  });

  it("the {sessionSummaries:false} opt-out reaches the handoff upstream search: no supplemental rows", async () => {
    const memory = await fixture("front");
    const search = vi.spyOn(memory, "search");
    const pack = await assemble(memory, { sessionSummaries: false }, ["front"]);
    expect(pack.entries).toHaveLength(0);
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1]?.[0].agentId).toBe("front");
    const upstream = retrievalOf(search, 1);
    expect(upstream).toMatchObject({ mode: "hybrid", episodicContext: true, sessionSummaries: false });
    // Only the switch differs from the main search: the rest of the default profile is kept.
    expect(upstream).toEqual(retrievalOf(search, 0));
  });

  it("an explicit own true keeps the upstream search on", async () => {
    const memory = await fixture("front");
    const search = vi.spyOn(memory, "search");
    const pack = await assemble(memory, { sessionSummaries: true }, ["front"]);
    expect(retrievalOf(search, 1)).toMatchObject({ sessionSummaries: true });
    expect(pack.entries.length).toBeGreaterThan(0);
  });

  it("forwards a hidden own recap opt-in without the target's ranking options", async () => {
    const memory = await fixture("front");
    const search = vi.spyOn(memory, "search");
    const retrieval = Object.defineProperty({ mode: "keyword", minScore: 1 }, "sessionSummaries", { value: true });
    const pack = await assemble(memory, retrieval, ["front"]);
    expect(retrievalOf(search, 1)).toEqual({ sessionSummaries: true });
    expect(pack.entries.length).toBeGreaterThan(0);
  });

  it("omits upstream retrieval for an explicit opt-out with ranking options", async () => {
    const memory = await fixture("front");
    const search = vi.spyOn(memory, "search");
    const pack = await assemble(memory, { mode: "keyword", sessionSummaries: false }, ["front"]);
    expect(search).toHaveBeenCalledTimes(2);
    expect(Object.hasOwn(search.mock.calls[1]![0], "retrieval")).toBe(false);
    expect(pack.entries).toHaveLength(0);
  });

  it("preserves the exact plan upstream in the presence of a recap opt-in", async () => {
    const memory = await fixture("front");
    const search = vi.spyOn(memory, "search");
    await assemble(memory, { mode: "keyword", sessionSummaries: true }, ["front"], '"Porcelain firing succeeded."');
    expect(retrievalOf(search, 1)).toEqual({ mode: "exact" });
  });
});

describe("a malformed own sessionSummaries opt-out fails closed", () => {
  const get = vi.fn(() => { throw new Error("unexpected sessionSummaries getter"); });
  const malformed: Array<[string, () => object]> = [
    ["string \"false\"", () => ({ sessionSummaries: "false" })],
    ["number 0", () => ({ sessionSummaries: 0 })],
    ["null", () => ({ sessionSummaries: null })],
    ["string \"true\"", () => ({ sessionSummaries: "true" })],
    ["accessor", () => Object.defineProperty({}, "sessionSummaries", { enumerable: true, configurable: true, get })]
  ];

  for (const [label, policy] of malformed) {
    it(`${label}: the main search turns the step off and keeps the default profile`, async () => {
      const memory = await fixture("back");
      const search = vi.spyOn(memory, "search");
      const pack = await assemble(memory, policy());
      expect(pack.entries).toHaveLength(0);
      expect(search).toHaveBeenCalledTimes(1);
      const query = search.mock.calls[0]![0];
      const retrieval = query.retrieval as Record<string, unknown>;
      expect(retrieval).toMatchObject({ mode: "hybrid", episodicContext: true, supersessionOrder: true, conversationFactValidity: "auto" });
      expect(Object.getOwnPropertyDescriptor(retrieval, "sessionSummaries")).toMatchObject({ value: false });
      // Still assembly-only: the same store query as the well-formed opt-out (default profile and limit kept).
      const reference = vi.spyOn(memory, "search");
      reference.mockClear();
      await assemble(memory, { sessionSummaries: false });
      const expected = reference.mock.calls[0]![0];
      expect(query.limit).toBe(expected.limit);
      expect(retrieval).toEqual(expected.retrieval);
      expect(get).not.toHaveBeenCalled();
    });

    it(`${label}: the handoff upstream search turns the step off`, async () => {
      const memory = await fixture("front");
      const search = vi.spyOn(memory, "search");
      const pack = await assemble(memory, policy(), ["front"]);
      expect(pack.entries).toHaveLength(0);
      expect(search).toHaveBeenCalledTimes(2);
      expect(Object.getOwnPropertyDescriptor(retrievalOf(search, 1)!, "sessionSummaries")).toMatchObject({ value: false });
      expect(get).not.toHaveBeenCalled();
    });
  }
});
