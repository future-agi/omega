import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack, type ContextPack } from "@omega/memory/stores";
import { assembleContextPack } from "./contexts.js";
import { createOmega } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemorySearchResult } from "./types.js";

const stamp = "2025-01-02T03:04:05.000Z";
function hit(id: string, content: string): MemorySearchResult {
  return { record: { id, scope: "global", content, importance: 0.5, tags: [], createdAt: stamp, updatedAt: stamp }, score: 1 };
}
const ROWS = [hit("ada1", "Ada visited the museum."), hit("ada2", "Ada likes green tea."), hit("ada3", "Ada owns a red bicycle.")];

function memoryAgent(contextBudget: number): AgentSpec {
  return { id: "a", name: "recall", instructions: "Answer the question.", model: "echo", memory: { enabled: true, scopes: ["global"], contextBudget } };
}

/** An agent with NO retrieval policy: the product defaults decide budget-first and the answer arm. */
async function assemble(contextBudget: number, rows = ROWS): Promise<ContextPack> {
  const memory = new InMemoryMemoryStore();
  vi.spyOn(memory, "search").mockResolvedValue(rows);
  const agent = memoryAgent(contextBudget);
  return assembleContextPack({ memory, agent, input: { input: "Where did Ada go?" }, context: { agent, sessionId: "s", runId: "r", traceId: "t" } });
}

/** The smallest budget that keeps some rows and omits the rest. */
async function partialPack(): Promise<ContextPack> {
  for (let budget = 1; budget < 600; budget += 1) {
    const pack = await assemble(budget);
    if (pack.entries.length > 0 && pack.omitted > 0) return pack;
  }
  throw new Error("no budget keeps some rows and omits the rest");
}

describe("the evidence memory context reports what the budget omitted", () => {
  it("OMITTED_LINE_RENDERED_AFTER_KEPT_ROWS", async () => {
    const partial = await partialPack();
    const text = renderContextPack(partial);
    expect(text).toContain(partial.entries[0]!.record.content);
    expect(text.endsWith(`\nOmitted memories due to budget: ${partial.omitted}`)).toBe(true);
  });

  it("ALL_OMITTED_RENDERS_HEADER_AND_OMITTED_LINE", async () => {
    const pack = await assemble(1);
    expect(pack.entries).toEqual([]);
    expect(pack.omitted).toBe(ROWS.length);
    expect(renderContextPack(pack)).toBe(`Memory context:\nOmitted memories due to budget: ${ROWS.length}`);
  });

  it("AGENT_SYSTEM_PROMPT_CARRIES_THE_OMITTED_LINE_WHEN_NO_RECORD_FITS", async () => {
    const memory = new InMemoryMemoryStore();
    vi.spyOn(memory, "search").mockResolvedValue(ROWS);
    const host = functionModel({ id: "host", respond: () => "answer" });
    const app = createOmega({ providers: [host], memory });
    await app.runtime.run({ ...memoryAgent(1), model: "host" }, { input: "Where did Ada go?", sessionId: "s" });
    const system = host.requests[0]!.messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
    expect(system).toContain("Memory context:\nOmitted memories due to budget: 3");
  });

  it("SELECTION_GUARD_KEPT_IDS_ARE_UNCHANGED", async () => {
    const ids = async (budget: number) => (await assemble(budget)).entries.map(({ record }) => record.id);
    expect(await ids(100_000)).toEqual(["ada1", "ada2", "ada3"]);
    expect(await ids(1)).toEqual([]);
    const partial = await partialPack();
    expect(partial.entries.map(({ record }) => record.id)).toEqual(ROWS.slice(0, partial.entries.length).map(({ record }) => record.id));
  });

  it("ACCOUNTING_GUARD_THE_NOTICE_IS_OUTSIDE_THE_BUDGET", async () => {
    // Reported sizes are those of the kept records alone; the notice counts in neither total nor overflow.
    const partial = await partialPack();
    const withoutNotice = renderContextPack({ ...partial, omitted: 0 });
    expect(partial.totalEstimatedTokens).toBe(Math.ceil(withoutNotice.length / 4));
    expect(partial.overflowTokens).toBe(Math.max(0, partial.totalEstimatedTokens - partial.tokenBudget));
    const none = await assemble(1);
    expect(none.totalEstimatedTokens).toBe(0);
    expect(none.overflowTokens).toBe(0);
  });
});
