import { describe, expect, it, vi } from "vitest";
import { createContextPackVersion, InMemoryMemoryStore, renderContextPack, type ContextPack } from "@omega/memory/stores";
import { memoryAnswerBasis } from "@omega/memory/machinery";
import { assembleContextPack, type MemoryRecallDetail } from "./contexts.js";
import type { AgentSpec, MemorySearchResult } from "./types.js";

const stamp = "2025-01-02T03:04:05.000Z";
function hit(id: string, content: string): MemorySearchResult {
  return { record: { id, scope: "global", content, importance: 0.5, tags: [], createdAt: stamp, updatedAt: stamp }, score: 1 };
}

const ROWS = [hit("ada1", "Ada visited the museum."), hit("ada2", "Ada likes green tea."), hit("ada3", "Ada owns a red bicycle.")];

/** An agent with NO retrieval policy: the product defaults decide budget-first and the answer arm. */
async function assemble(rows: MemorySearchResult[], contextBudget: number, memoryExtra: Record<string, unknown> = {}) {
  const memory = new InMemoryMemoryStore();
  vi.spyOn(memory, "search").mockResolvedValue(rows);
  const agent: AgentSpec = { id: "a", name: "recall", instructions: "Answer the question.", model: "echo",
    memory: { enabled: true, scopes: ["global"], contextBudget, ...memoryExtra } };
  const details: MemoryRecallDetail[] = [];
  const pack = await assembleContextPack({ memory, agent, input: { input: "Where did Ada go?" },
    context: { agent, sessionId: "s", runId: "r", traceId: "t" }, onRecalled: (detail) => details.push(detail) });
  expect(details).toHaveLength(1);
  expect(details[0]).toMatchObject({ entryCount: pack.entries.length, omitted: pack.omitted, resultCount: rows.length });
  return pack;
}

function mandatoryPrompt(pack: ContextPack): string {
  let policy = pack.answerPolicy!.replace(/^Current date \(UTC\): [^\n]+\n/u, "");
  for (const { citation, record } of pack.entries) policy = policy.replace(`\n${JSON.stringify({ citation, ...memoryAnswerBasis(record) })}`, "");
  return renderContextPack({ ...pack, answerPolicy: policy });
}

describe("budget-first recall with a small context budget under the product defaults", () => {
  it("SMALL_BUDGET_512_SERVES_ENTRIES_WITHOUT_THE_ANSWER_POLICY", async () => {
    const pack = await assemble(ROWS, 512);
    expect(pack.entries.length).toBeGreaterThanOrEqual(1);
    expect(pack.answerPolicy).toBeUndefined();
    expect(renderContextPack(pack)).not.toContain("Mode: question-sensitive.");
    expect(pack.answerPolicySkipped).toBe("budget");
    expect(Math.ceil(renderContextPack(pack).length / 4)).toBeLessThanOrEqual(512);
    expect(pack.overflowTokens).toBe(0);
    expect(pack.version).toEqual(createContextPackVersion(pack));
  });

  it("LARGE_BUDGET_4000_KEEPS_POLICY_AND_ALL_ENTRIES", async () => {
    const pack = await assemble(ROWS, 4000);
    expect(pack.entries.map(({ record }) => record.id)).toEqual(["ada1", "ada2", "ada3"]);
    expect(pack.answerPolicy).toContain("Mode: question-sensitive.");
    expect(pack.answerPolicySkipped).toBeUndefined();
  });

  it("BUDGET_FOR_POLICY_AND_ONE_ENTRY_SERVES_POLICY_PLUS_EXACTLY_ONE", async () => {
    const one = mandatoryPrompt(await assemble([ROWS[0]!], 4000));
    const pack = await assemble(ROWS.slice(0, 2), Math.ceil(one.length / 4));
    expect(pack.entries.map(({ record }) => record.id)).toEqual(["ada1"]);
    expect(pack.answerPolicy).toContain("Mode: question-sensitive.");
    expect(pack.answerPolicySkipped).toBeUndefined();
    expect(pack.omitted).toBe(1);
  });

  it("OWN_FALSE_BUDGET_FIRST_KEEPS_THE_OLD_PACKING", async () => {
    const pack = await assemble(ROWS, 512, { budgetFirstRecall: false });
    expect(pack.entries.length).toBeGreaterThanOrEqual(1);
    expect(pack.answerPolicySkipped).toBeUndefined();
  });
});
