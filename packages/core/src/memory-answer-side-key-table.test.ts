import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import * as contexts from "./contexts.js";
import type { AgentSpec, MemoryQuery, RuntimeContext } from "./types.js";

// One table for the assembly-only retrieval keys, the shared answerSideOn parser (default ON),
// and memoryQuestionShaped. The table and both helpers are looked up on the namespace so a missing export fails by name.

const spec: AgentSpec = {
  id: "answer-side", name: "Answer side", instructions: "Answer from memory.", model: "unused",
  memory: { enabled: true, scopes: ["user"], topK: 2, writeUserMessages: false, writeAssistantMessages: false }
};
const context: RuntimeContext = { runId: "run", traceId: "trace", agent: spec, sessionId: "session", userId: "fixture-user" };
const DUMMY = "dummyAssemblyOnlyKey";

async function queryFor(retrieval: object, options?: object): Promise<MemoryQuery> {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const record = await memory.put({ scope: "user", ownerId: "fixture-user", content: "I prefer tea.", tags: [], importance: 0.5 });
  const search = vi.spyOn(memory, "search").mockResolvedValue([{ record, score: 1 }]);
  const agent: AgentSpec = { ...spec, memory: { ...spec.memory!, retrieval: retrieval as never } };
  await contexts.assembleContextPack({ memory, agent, context, input: { input: "What drink do I prefer?", userId: "fixture-user" }, ...(options === undefined ? {} : { options }) } as never);
  return search.mock.calls.at(-1)![0];
}

describe("assembly-only key table", () => {
  it("TABLE_DRIVES_ALL_SITES: a key added to the table is masked from the store query and counts as assembly-only", async () => {
    const table = (contexts as unknown as { ASSEMBLY_ONLY_KEYS: Record<string, object> }).ASSEMBLY_ONLY_KEYS;
    expect(table).toBeDefined();
    const baseline = await queryFor({ derivedNotes: true });
    table[DUMMY] = { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true };
    try {
      // Policy path (no answer override): the key never reaches the store query.
      const plain = await queryFor({ mode: "keyword", [DUMMY]: true });
      expect(Object.hasOwn(plain.retrieval ?? {}, DUMMY)).toBe(false);
      // Copy path (an assembly override of the answer arm): same.
      const copied = await queryFor({ mode: "keyword", [DUMMY]: true }, { answerFromRecalledEvidence: true });
      expect(Object.hasOwn(copied.retrieval ?? {}, DUMMY)).toBe(false);
      // Assembly-only everywhere: a policy holding only that key takes the default profile, like derivedNotes does.
      const only = await queryFor({ [DUMMY]: true });
      expect(only.retrieval).toEqual(baseline.retrieval);
    } finally {
      delete table[DUMMY];
    }
    // Removed again: the key is an ordinary ranking knob and is forwarded.
    expect(Object.hasOwn((await queryFor({ mode: "keyword", [DUMMY]: true })).retrieval ?? {}, DUMMY)).toBe(true);
  });
});

describe("answerSideOn", () => {
  const KEY = "someAnswerSideKey";
  const on = (options?: object, retrieval?: object): boolean => {
    const fn = (contexts as unknown as { answerSideOn: (request: object, key: string) => boolean }).answerSideOn;
    return fn({ agent: { ...spec, memory: { ...spec.memory!, ...(retrieval === undefined ? {} : { retrieval }) } }, ...(options === undefined ? {} : { options }) }, KEY);
  };

  it("ANSWER_SIDE_TRUTH_TABLE: absent and own undefined are ON; own false is OFF; accessor, inherited and non-boolean are absent", () => {
    expect(on()).toBe(true);
    expect(on({}, {})).toBe(true);
    expect(on({ [KEY]: undefined })).toBe(true);
    expect(on({ [KEY]: false })).toBe(false);
    expect(on({ [KEY]: true }, { [KEY]: false })).toBe(true);
    expect(on(undefined, { [KEY]: false })).toBe(false);
    expect(on({ [KEY]: undefined }, { [KEY]: false })).toBe(false);
    let reads = 0;
    const accessor = Object.defineProperty({}, KEY, { get() { reads += 1; return false; }, enumerable: true });
    expect(on(accessor)).toBe(true);
    expect(on(undefined, accessor)).toBe(true);
    expect(reads).toBe(0);
    expect(on(Object.create({ [KEY]: false }))).toBe(true);
    expect(on(undefined, Object.create({ [KEY]: false }))).toBe(true);
    expect(on({ [KEY]: "false" })).toBe(true);
    expect(on({ [KEY]: "off" })).toBe(true);
    expect(on({ [KEY]: 0 })).toBe(true);
    expect(on({ [KEY]: null })).toBe(true);
  });
});

describe("memoryQuestionShaped", () => {
  const shaped = (query: string): boolean => (contexts as unknown as { memoryQuestionShaped: (q: string) => boolean }).memoryQuestionShaped(query);

  it("QUESTION_SHAPED: questions pass; tasks, empty text and non-strings do not", () => {
    expect(shaped("What drink do I prefer?")).toBe(true);
    expect(shaped("  when did we last meet  ")).toBe(true);
    expect(shaped("How many trips did I take")).toBe(true);
    expect(shaped("Did Caroline go camping")).toBe(true);
    expect(shaped("my sister's name?")).toBe(true);
    expect(shaped("Write a config with a timeout")).toBe(false);
    expect(shaped("Summarise the meeting notes.")).toBe(false);
    expect(shaped("Whatever, ship it.")).toBe(false);
    expect(shaped("")).toBe(false);
    expect(shaped("   ")).toBe(false);
  });
});
