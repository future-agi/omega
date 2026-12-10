import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryAnswerBasis, memoryAnswerContract } from "@omega/memory/machinery";
import { InMemoryMemoryStore, renderContextPack, type ContextPack } from "@omega/memory/stores";
import { assembleContextPack, createContextVersionRecord, type ContextAssemblyOptions, type MemoryRecallDetail } from "./contexts.js";
import type { AgentSpec, MemoryQuery, RuntimeContext } from "./types.js";

// jointAnswerSupport is an assembly OPTION only (never a retrieval-policy key). Options are passed with
// casts so the OFF cases compile and pass before the option exists; only the ON cases fail at BASE.
const timestamp = "2026-01-01T00:00:00.000Z";
const caroline = "Caroline researched adoption agencies.";
const melanie = "Melanie went camping.";
const splitQuestion = "Who went camping, Caroline or Melanie?";
const absentQuestion = "Did Caroline and Jordan go camping?";
const noAnchorQuestion = "what did someone research about adoption agencies?";
const arm = { answerFromRecalledEvidence: true, currentDate: false } as const;
const REFUSAL = "If the memories do not contain the answer, say exactly: no information available.";
const GROUNDED = "answerPolicyGate: grounded-no-support";
const EVIDENCE = "answerPolicyGate: evidence";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** The store returns a fixed list in a fixed order (Caroline first), whatever the retrieval mode. */
function fixture(searchContents: (query: MemoryQuery) => readonly string[] = () => [caroline, melanie]) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(timestamp));
  const memory = new InMemoryMemoryStore({ embedder: null });
  const search = vi.spyOn(memory, "search").mockImplementation(async (query) => searchContents(query).map((content, index) => ({
    record: { id: `fixture-${index}`, scope: "user" as const, ownerId: "user", content, tags: [], importance: 1,
      createdAt: timestamp, updatedAt: timestamp },
    score: 1 - index / 10
  })));
  const assemble = async (options: ContextAssemblyOptions | undefined, question = splitQuestion) => {
    const agent: AgentSpec = { id: "joint-answer-support", name: "Joint answer support", instructions: "Answer the question.",
      model: "unused", memory: { enabled: true, scopes: ["user"], topK: 2, retrieval: {} } };
    const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "session", userId: "user", agent };
    const recalled: MemoryRecallDetail[] = [];
    const pack = await assembleContextPack({ memory, agent, context, input: { input: question, userId: "user" },
      onRecalled: (detail) => recalled.push(detail), ...(options === undefined ? {} : { options }) });
    const record = createContextVersionRecord({ pack, agent, context, capture: "rendered" });
    return { pack, record, prompt: renderContextPack(pack), recalled, stored: await memory.list() };
  };
  return { assemble, search, memory };
}

const joint = (options: object): ContextAssemblyOptions => ({ ...options, jointAnswerSupport: true } as ContextAssemblyOptions);

/** The mandatory prompt: the rendered pack without the optional date line and per-entry basis rows. */
function mandatoryPrompt(pack: ContextPack): string {
  let policy = pack.answerPolicy!.replace(/^Current date \(UTC\): [^\n]+\n/u, "");
  for (const { citation, record } of pack.entries) policy = policy.replace(`\n${JSON.stringify({ citation, ...memoryAnswerBasis(record) })}`, "");
  return renderContextPack({ ...pack, answerPolicy: policy });
}

describe("product joint answer subject support", () => {
  describe("JOINT_OFF_BYTES_UNCHANGED", () => {
    const variants: ReadonlyArray<readonly [string, () => ContextAssemblyOptions]> = [
      ["own false", () => ({ ...arm, jointAnswerSupport: false } as ContextAssemblyOptions)],
      ["own string \"true\"", () => ({ ...arm, jointAnswerSupport: "true" } as unknown as ContextAssemblyOptions)],
      ["own number 1", () => ({ ...arm, jointAnswerSupport: 1 } as unknown as ContextAssemblyOptions)],
      ["own null", () => ({ ...arm, jointAnswerSupport: null } as unknown as ContextAssemblyOptions)],
      ["inherited true", () => Object.assign(Object.create({ jointAnswerSupport: true }) as object, arm) as ContextAssemblyOptions],
      ["getter returning true", () => Object.defineProperty({ ...arm }, "jointAnswerSupport", { enumerable: true, get: () => true }) as ContextAssemblyOptions]
    ];
    for (const question of [splitQuestion, absentQuestion, noAnchorQuestion]) {
      for (const [name, make] of variants) {
        it(`${name} (${question}): pack, rendered context, version hash, onRecalled and store equal omitted`, async () => {
          const { assemble } = fixture();
          const omitted = await assemble({ ...arm }, question);
          const variant = await assemble(make(), question);
          expect(variant.pack).toEqual(omitted.pack);
          expect(variant.pack.answerPolicy).toBe(omitted.pack.answerPolicy);
          expect(variant.prompt).toBe(omitted.prompt);
          expect(variant.pack.version).toEqual(omitted.pack.version);
          expect(variant.record).toEqual(omitted.record);
          expect(variant.recalled).toEqual(omitted.recalled);
          expect(variant.stored).toEqual(omitted.stored);
        });
      }
    }

    it("a throwing getter is never invoked and equals omitted", async () => {
      const { assemble } = fixture();
      const getter = vi.fn(() => { throw new Error("jointAnswerSupport getter ran"); });
      const omitted = await assemble({ ...arm });
      const accessor = await assemble(Object.defineProperty({ ...arm }, "jointAnswerSupport", { enumerable: true, get: getter }) as ContextAssemblyOptions);
      expect(getter).not.toHaveBeenCalled();
      expect(accessor.pack).toEqual(omitted.pack);
      expect(accessor.prompt).toBe(omitted.prompt);
      expect(accessor.pack.version).toEqual(omitted.pack.version);
      expect(accessor.recalled).toEqual(omitted.recalled);
    });

    it("with the answer arm off, jointAnswerSupport true alone changes nothing", async () => {
      const { assemble } = fixture();
      const omitted = await assemble({ currentDate: false });
      const on = await assemble(joint({ currentDate: false }));
      expect(on.pack).toEqual(omitted.pack);
      expect(on.prompt).toBe(omitted.prompt);
      expect(on.pack.answerPolicy).toBeUndefined();
      const offByFlag = await assemble(joint({ ...arm, answerFromRecalledEvidence: false }));
      expect(offByFlag.prompt).toBe(omitted.prompt);
    });
  });

  it("JOINT_SPLIT_ANCHORS_GET_EVIDENCE_GATE", async () => {
    const { assemble } = fixture();
    const off = await assemble({ ...arm });
    const on = await assemble(joint(arm));
    expect(off.pack.answerPolicy).toContain(GROUNDED);
    expect(on.pack.answerPolicy).toContain(EVIDENCE);
    expect(on.pack.answerPolicy).not.toContain(GROUNDED);
    expect(on.pack.answerPolicy).toContain(memoryAnswerContract("question-sensitive"));
    expect(on.pack.answerPolicy).toContain(REFUSAL);
    // Selection is untouched: only the policy (and so the version hash) moves.
    expect(on.pack.entries).toEqual(off.pack.entries);
    expect(on.pack.omitted).toBe(off.pack.omitted);
    expect(on.pack.version.id).not.toBe(off.pack.version.id);
    expect(on.record.version.answerPolicy).toBe(on.pack.answerPolicy);
  });

  it("JOINT_ABSENT_ANCHOR_STAYS_GROUNDED", async () => {
    const { assemble } = fixture();
    const off = await assemble({ ...arm }, absentQuestion);
    const on = await assemble(joint(arm), absentQuestion);
    expect(on.pack.answerPolicy).toContain(GROUNDED);
    expect(on.pack.answerPolicy).toContain(REFUSAL);
    expect(on.pack.answerPolicy).toBe(off.pack.answerPolicy);
  });

  it("JOINT_NO_ANCHOR_QUESTION_UNCHANGED", async () => {
    const { assemble } = fixture();
    const off = await assemble({ ...arm }, noAnchorQuestion);
    const on = await assemble(joint(arm), noAnchorQuestion);
    expect(off.pack.answerPolicy).toBeTypeOf("string");
    expect(on.pack.answerPolicy).toBe(off.pack.answerPolicy);
    expect(on.pack).toEqual(off.pack);
  });

  it("JOINT_IGNORED_UNDER_STRICT", async () => {
    const { assemble } = fixture();
    for (const question of [splitQuestion, absentQuestion, noAnchorQuestion]) {
      const strict = await assemble({ ...arm, strictAnswerSupport: true }, question);
      const both = await assemble(joint({ ...arm, strictAnswerSupport: true }), question);
      expect(both.pack).toEqual(strict.pack);
      expect(both.prompt).toBe(strict.prompt);
      expect(both.pack.version).toEqual(strict.pack.version);
    }
  });

  it("JOINT_NEVER_REACHES_STORE_QUERY", async () => {
    const { assemble, search } = fixture();
    await assemble({ ...arm });
    await assemble(joint(arm));
    expect(search).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(search.mock.calls[1])).toBe(JSON.stringify(search.mock.calls[0]));
    expect(JSON.stringify(search.mock.calls[1])).not.toContain("jointAnswerSupport");
  });

  it("JOINT_BUDGET_FIRST_PREFIX", async () => {
    const budgetFirst = { ...arm, budgetFirstRecall: true } as const;
    // The budget that exactly fits the Caroline-only pack (grounded either way) with its mandatory policy.
    const alone = await fixture(() => [caroline]).assemble(joint({ ...budgetFirst, tokenBudget: 5000 }));
    expect(alone.pack.entries).toHaveLength(1);
    const tight = Math.ceil(mandatoryPrompt(alone.pack).length / 4);
    const { assemble } = fixture();
    const cut = await assemble(joint({ ...budgetFirst, tokenBudget: tight }));
    expect(cut.pack.omitted).toBeGreaterThan(0);
    expect(cut.pack.entries.map(({ record }) => record.content)).toEqual([caroline]);
    expect(cut.pack.answerPolicy).toContain(GROUNDED);
    const room = await assemble(joint({ ...budgetFirst, tokenBudget: 5000 }));
    expect(room.pack.entries.map(({ record }) => record.content)).toEqual([caroline, melanie]);
    expect(room.pack.omitted).toBe(0);
    expect(room.pack.answerPolicy).toContain(EVIDENCE);
  });

  it("JOINT_EVIDENCE_KEEPS_REFUSAL_LINE: anchors present but no record answers, the refusal duty stays in the contract", async () => {
    const { assemble } = fixture(() => ["Caroline ate lunch.", "Melanie went hiking."]);
    const on = await assemble(joint(arm), "Did Caroline go camping with Melanie?");
    expect(on.pack.answerPolicy).toContain(EVIDENCE);
    expect(on.pack.answerPolicy).toContain(memoryAnswerContract("question-sensitive"));
    expect(on.pack.answerPolicy).toContain("Nonempty recall is not proof that the answer is present");
    expect(on.pack.answerPolicy).toContain(REFUSAL);
  });
});
