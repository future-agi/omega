import { describe, expect, it, vi } from "vitest";
import { memoryAnswerBasis } from "@omega/memory/machinery";
import { createContextPackVersion, InMemoryMemoryStore, renderContextPack, type ContextPack } from "@omega/memory/stores";
import { assembleContextPack, type MemoryRecallDetail } from "./contexts.js";
import type { AgentSpec, MemorySearchResult } from "./types.js";

const stamp = "2025-01-02T03:04:05.000Z";
function hit(id: string, content: string): MemorySearchResult {
  return { record: { id, scope: "global", content, importance: 0.5, tags: [], createdAt: stamp, updatedAt: stamp }, score: 1 };
}

async function assemble(rows: MemorySearchResult[], tokenBudget: number) {
  const memory = new InMemoryMemoryStore();
  vi.spyOn(memory, "search").mockResolvedValue(rows);
  const agent: AgentSpec = { id: "a", name: "recall", instructions: "Answer the question.", model: "echo",
    memory: { enabled: true, scopes: ["global"], retrieval: { answerFromRecalledEvidence: true } } };
  const details: MemoryRecallDetail[] = [];
  const pack = await assembleContextPack({ memory, agent, input: { input: "Where did Ada go?" },
    context: { agent, sessionId: "s", runId: "r", traceId: "t" }, options: { budgetFirstRecall: true, tokenBudget },
    onRecalled: (detail) => details.push(detail) });
  expect(details).toHaveLength(1);
  expect(details[0]).toMatchObject({ entryCount: pack.entries.length, omitted: pack.omitted, resultCount: rows.length });
  // The omitted-memories notice is outside the budget: the reported size leaves it out.
  expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4));
  expect(pack.version).toEqual(createContextPackVersion(pack));
  return pack;
}

// Measure the actual default reader prompt. The date, per-entry basis rows and recordTimes are optional.
function mandatoryPrompt(pack: ContextPack): string {
  let policy = pack.answerPolicy!.replace(/^Current date \(UTC\): [^\n]+\n/u, "");
  for (const { citation, record } of pack.entries) policy = policy.replace(`\n${JSON.stringify({ citation, ...memoryAnswerBasis(record) })}`, "");
  const { recordTimes: _rt, ...withoutRecordTimes } = pack;
  return renderContextPack({ ...withoutRecordTimes, answerPolicy: policy });
}

describe("budget-first assembly with the default evidence answer contract", () => {
  it("ON_DEFAULT_ANSWER_CONTRACT_COUNTS_TOWARD_FIRST_UNIT", async () => {
    const rows = [hit("ada", "Ada visited the museum.")];
    const ample = await assemble(rows, 5000);
    const prompt = mandatoryPrompt(ample);
    expect(prompt).toContain("Mode: question-sensitive.");
    expect(prompt).toContain("answerPolicyGate: evidence");
    const exact = Math.ceil(prompt.length / 4);
    const fit = await assemble(rows, exact);
    expect(renderContextPack(fit)).toBe(prompt);
    expect(fit.overflowTokens).toBe(0);
    const short = await assemble(rows, exact - 1);
    // The policy no longer fits beside the one entry, but the entry fits on its own: it is served without the policy.
    expect(short.entries.map(({ record }) => record.id)).toEqual(["ada"]);
    expect(short.answerPolicy).toBeUndefined();
    expect(short.answerPolicySkipped).toBe("budget");
    expect(short.omitted).toBe(0);
    expect(short.overflowTokens).toBe(0);
    const none = await assemble(rows, 1);
    expect(none.entries).toEqual([]);
    expect(none.omitted).toBe(1);
    // Nothing fits, so the context is the header and the omitted line (outside the budget), not "".
    expect(renderContextPack(none)).toBe("Memory context:\nOmitted memories due to budget: 1");
  });

  it("ON_DEFAULT_POLICY_CHARGES_GATE_CHANGE_AND_KEEPS_DIALOGUE_ATOMIC", async () => {
    const group = { anchorId: "ask", recordIds: ["ask", "reply"] };
    const rows = [hit("lead", "Bora went outdoors."), { ...hit("ask", "Where was the exhibit?"), dialogueGroup: group },
      { ...hit("reply", "Ada visited the museum."), dialogueGroup: group }];
    const prompt = mandatoryPrompt(await assemble(rows, 5000));
    const exact = Math.ceil(prompt.length / 4);
    expect(renderContextPack(await assemble(rows, exact))).toBe(prompt);
    const short = await assemble([...rows, hit("tail", "Cheap tail.")], exact - 1);
    expect(short.entries.map(({ record }) => record.id)).toEqual(["lead"]);
    expect(short.omitted).toBe(3);
    expect(short.answerPolicy).toContain("answerPolicyGate: grounded-no-support");
    expect(Math.ceil(renderContextPack({ ...short, omitted: 0 }).length / 4)).toBeLessThanOrEqual(exact - 1);
    expect(short.overflowTokens).toBe(0);
  });
});
