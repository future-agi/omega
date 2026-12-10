// D2: opt-in `derivedNotes` (assembly option and retrieval policy key). Evidence class: deterministic fixtures, a mocked
// store search returning records that carry conversation-fact metadata; no model call.
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, createContextPackVersion, renderContextPack } from "@omega/memory/stores";
import { createConversationFactWriter, ingestMemoryConversation } from "@omega/memory/ingest";
import { assembleContextPack, assembleRepairedContextPack, createContextVersionRecord, type ContextAssemblyOptions, type ContextRepairPolicyResolution } from "./contexts.js";
import type { AgentSpec, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, RuntimeContext } from "./types.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const LAST_EVIDENCE = "Caroline read book number 3.";
const NOTES_HEADER = "Derived notes (computed from the records above; verify against them)";
vi.mock("./id.js", () => ({ createId: (prefix: string) => `${prefix}_x`, nowIso: () => "2026-01-01T00:00:00.000Z" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function bookRecord(index: number, withFact: boolean): MemoryRecord {
  const day = `2026-0${index + 1}-05`;
  return {
    id: `book-${index}`, scope: "user", ownerId: "user", content: `Caroline read book number ${index}.`, tags: [], importance: 1,
    createdAt: timestamp, updatedAt: timestamp,
    ...(withFact ? { metadata: {
      source: { conversationId: "c", sessionId: `s${index}`, timestamp: `${day}T10:00:00.000Z` },
      fact: { version: "conversation-fact/v1", subject: "Caroline", relation: "read", object: `Book${index}`, event: true, negated: false, assertionStatus: "asserted" }
    } } : {})
  } as MemoryRecord;
}

function fixture(withFact = true, search: (query: MemoryQuery) => void = () => undefined) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(timestamp));
  const memory = new InMemoryMemoryStore({ embedder: null });
  vi.spyOn(memory, "search").mockImplementation(async (query) => {
    search(query);
    return [0, 1, 2, 3].map((i) => ({ record: bookRecord(i, withFact), score: 1 - i / 10 }));
  });
  return async (options?: ContextAssemblyOptions, retrieval: MemoryRetrievalPolicy = {}) => {
    const agent: AgentSpec = { id: "derived-notes", name: "Derived notes", instructions: "Answer.", model: "unused",
      memory: { enabled: true, scopes: ["user"], topK: 4, retrieval } };
    const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "session", userId: "user", agent };
    const pack = await assembleContextPack({ memory, agent, context, input: { input: "What did Caroline read?", userId: "user" },
      ...(options === undefined ? {} : { options }) });
    return { pack, prompt: renderContextPack(pack), record: createContextVersionRecord({ pack, agent, context, capture: "rendered" }) };
  };
}

describe("derivedNotes ON", () => {
  it("renders a cited 'Derived notes' section AFTER the verbatim evidence, from the assembly option", async () => {
    const { prompt } = await fixture()({ derivedNotes: true } as ContextAssemblyOptions);
    const memoryAt = prompt.indexOf(LAST_EVIDENCE), notesAt = prompt.indexOf(NOTES_HEADER);
    expect(memoryAt).toBeGreaterThanOrEqual(0);
    expect(notesAt).toBeGreaterThan(memoryAt);
    const section = prompt.slice(notesAt);
    expect(section).toContain("Caroline read: 4 items");
    for (let i = 0; i < 4; i++) expect(section).toContain(`Book${i} (2026-0${i + 1}-05, [mem:book-${i}])`);
    expect(prompt.slice(0, notesAt)).not.toContain("Book0 (2026");
  });

  it("is also enabled by the agent's retrieval policy, and an own data boolean on the options overrides it", async () => {
    const assemble = fixture();
    expect((await assemble(undefined, { derivedNotes: true } as MemoryRetrievalPolicy)).prompt).toContain(NOTES_HEADER);
    expect((await assemble({ derivedNotes: false } as ContextAssemblyOptions, { derivedNotes: true } as MemoryRetrievalPolicy)).prompt).not.toContain(NOTES_HEADER);
  });

  it("changes the version hash and reports its tokens in totalEstimatedTokens", async () => {
    const assemble = fixture();
    const off = await assemble(), on = await assemble({ derivedNotes: true } as ContextAssemblyOptions);
    expect(on.pack.version).not.toEqual(off.pack.version);
    expect(on.pack.totalEstimatedTokens).toBeGreaterThan(off.pack.totalEstimatedTokens);
  });

  it("records without fact metadata give no note: the pack equals OFF", async () => {
    const assemble = fixture(false);
    const off = await assemble(), on = await assemble({ derivedNotes: true } as ContextAssemblyOptions);
    expect(on.pack).toEqual(off.pack);
    expect(on.prompt).toBe(off.prompt);
  });

  it("the key never reaches the store query", async () => {
    const queries: MemoryQuery[] = [];
    const assemble = fixture(true, (q) => queries.push(q));
    await assemble();
    await assemble({ derivedNotes: true } as ContextAssemblyOptions, { derivedNotes: true } as MemoryRetrievalPolicy);
    expect(queries).toHaveLength(2);
    expect(JSON.stringify(queries[1])).not.toContain("derivedNotes");
    // A plain policy holding only assembly keys sets no ranking: the default recall applies, as for reasonOverMemories.
    // W-ON-1: the default recall is now the full product profile, not just hybrid + gistRescue; no assembly-only key is in it.
    expect(queries[1]!.retrieval).toMatchObject({ mode: "hybrid", gistRescue: true, rankFusion: "rrf" });
    // answerFromRecalledEvidence is the one profile key the answer arm forwards to recall by design (pre-existing contract).
    for (const key of ["derivedNotes", "preferenceProfile", "jointAnswerSupport", "preferenceAnswerContract", "budgetFirstRecall"]) {
      expect(queries[1]!.retrieval).not.toHaveProperty(key);
    }
  });
});

describe("derivedNotes OFF is byte-identical to omitted", () => {
  const variants: ReadonlyArray<readonly [string, () => ContextAssemblyOptions]> = [
    ["own false", () => ({ derivedNotes: false } as ContextAssemblyOptions)],
    ["own string \"true\"", () => ({ derivedNotes: "true" } as unknown as ContextAssemblyOptions)],
    ["inherited true", () => Object.create({ derivedNotes: true }) as ContextAssemblyOptions],
    ["own number 1", () => ({ derivedNotes: 1 } as unknown as ContextAssemblyOptions)]
  ];
  for (const [name, make] of variants) {
    it(`${name}: pack, rendered context and version equal omitted`, async () => {
      const assemble = fixture();
      const omitted = await assemble(), variant = await assemble(make());
      expect(variant.pack).toEqual(omitted.pack);
      expect(variant.prompt).toBe(omitted.prompt);
      expect(variant.pack.version).toEqual(omitted.pack.version);
      expect(variant.record).toEqual(omitted.record);
      expect(variant.prompt).not.toContain(NOTES_HEADER);
    });
  }

  it("a throwing accessor (option or policy) is never invoked and equals omitted", async () => {
    const assemble = fixture();
    const getter = vi.fn(() => { throw new Error("derivedNotes getter ran"); });
    const omitted = await assemble();
    // W-ON-1: an assembly-only policy gets the default profile (notes on); the ignored accessor must equal that default, not the {} policy.
    const profileDefault = await assemble(undefined, { derivedNotes: undefined } as MemoryRetrievalPolicy);
    const viaOption = await assemble(Object.defineProperty({}, "derivedNotes", { enumerable: true, get: getter }) as ContextAssemblyOptions);
    const viaPolicy = await assemble(undefined, Object.defineProperty({}, "derivedNotes", { enumerable: true, get: getter }) as MemoryRetrievalPolicy);
    expect(getter).not.toHaveBeenCalled();
    expect(viaOption.prompt).toBe(omitted.prompt);
    expect(viaPolicy.prompt).toBe(profileDefault.prompt);
  });
});

// d2fix (lens #6383): omissions are reported, the repaired path behaves like the ordinary one, and the whole chain is live.
describe("derivedNotes: budget omission is reported (d2fix)", () => {
  it("a budget the notes would overflow omits the section and records that on the pack", async () => {
    const assemble = fixture();
    const off = await assemble();
    const tokenBudget = off.pack.totalEstimatedTokens;
    const on = await assemble({ derivedNotes: true, tokenBudget } as ContextAssemblyOptions);
    expect(on.prompt).not.toContain(NOTES_HEADER);
    expect((on.pack as { derivedNotesOmitted?: string }).derivedNotesOmitted).toBe("budget");
    expect(on.pack.entries).toEqual((await assemble({ tokenBudget } as ContextAssemblyOptions)).pack.entries);
    expect(on.pack.version).toEqual(createContextPackVersion(on.pack));
    // A pack that fits, and a pack with no note, report nothing.
    expect((await assemble({ derivedNotes: true } as ContextAssemblyOptions)).pack).not.toHaveProperty("derivedNotesOmitted");
    const none = fixture(false);
    expect((await none({ derivedNotes: true, tokenBudget: 1 } as ContextAssemblyOptions)).pack).not.toHaveProperty("derivedNotesOmitted");
  });
});

describe("derivedNotes on the repaired path (d2fix)", () => {
  it("adds the same notes after the repaired evidence, and OFF stays identical", async () => {
    const agent: AgentSpec = { id: "a", name: "Notes", instructions: "Answer.", model: "unused",
      memory: { enabled: true, scopes: ["workspace"], topK: 4, contextBudget: 100000, writeUserMessages: false, writeAssistantMessages: false,
        retrieval: {} /* W-ON-1: an own ranking policy opts out of the default profile, so OFF stays identical */ } };
    const context: RuntimeContext = { runId: "run", traceId: "trace", agent, sessionId: "session", workspaceId: "w" };
    const memory = new InMemoryMemoryStore({ embedder: null });
    for (let i = 0; i < 4; i++) {
      const record = bookRecord(i, true);
      await memory.put({ scope: "workspace", workspaceId: "w", agentId: "a", content: record.content, tags: [], importance: 0.5, metadata: record.metadata! });
    }
    const request = { memory, agent, context, input: { input: "What did Caroline read?", workspaceId: "w" } };
    const preferredPack = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, answerContract: false } });
    expect(preferredPack.entries.length).toBe(4);
    const preferred = createContextVersionRecord({ pack: preferredPack, agent, context });
    const repairPolicy: ContextRepairPolicyResolution = { preferred, policy: {
      id: "repair-record", policyId: "repair-policy", version: 1, status: "promoted", fingerprint: "fixture",
      applicationId: "application", rehearsalId: "rehearsal", planId: "plan", comparisonId: "comparison",
      before: "before", after: preferred.id, candidateContextRecordId: preferred.id, rollbackContextRecordId: "before",
      decision: "promote_candidate", applied: true, applyReady: true, dryRun: false, evidenceRefs: [], policyPatch: {}, tags: [],
      createdAt: timestamp, updatedAt: timestamp
    } };
    const off = (await assembleRepairedContextPack({ ...request, repairPolicy })).pack;
    const on = (await assembleRepairedContextPack({ ...request, repairPolicy, options: { derivedNotes: true } as ContextAssemblyOptions })).pack;
    expect(renderContextPack(off)).not.toContain(NOTES_HEADER);
    const prompt = renderContextPack(on);
    expect(prompt).toContain(NOTES_HEADER);
    expect(prompt.indexOf(NOTES_HEADER)).toBeGreaterThan(prompt.indexOf("Caroline read book number"));
    expect(prompt).toContain("Caroline read: 4 items");
    expect(on.entries).toEqual(off.entries);
    expect(on.version).toEqual(createContextPackVersion(on));
  });
});

describe("derivedNotes end to end with a scripted extractor (d2fix liveness)", () => {
  it("scripted completions -> fact writer -> admission -> stored records -> assembly gives the dated timeline", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: true });
    const sentences: Record<string, [string, string]> = {
      "I live in Paris.": ["Ari lives in Paris.", "Paris"], "I moved to Lyon.": ["Ari lives in Lyon.", "Lyon"]
    };
    const complete = vi.fn(async (prompt: string) => {
      const json = JSON.parse(prompt.slice(prompt.indexOf('{"participants"'))) as { sources: Array<{ recordId: string; start: number; end: number; content: string }> };
      const source = json.sources.at(-1)!;
      const [content, city] = sentences[source.content]!;
      return JSON.stringify({ facts: [{ subject: "Ari", subjectId: "ari", relation: "state:residence.city", object: city, content, kind: "semantic",
        assertionStatus: "asserted", negated: false, event: false, supports: [{ recordId: source.recordId, start: source.start, end: source.end, quote: source.content }] }] });
    });
    const factWriter = createConversationFactWriter({ complete });
    const turn = (sessionId: string, text: string, at: string) => ({ conversationId: "conv", sessionId, binding: { scope: "session" as const, sessionId: "tenant" },
      participants: [{ id: "ari", name: "Ari" }], turns: [{ turnId: `${sessionId}-t`, turnIndex: 0, speaker: "ari", role: "user" as const, timestamp: at, content: text }] });
    await ingestMemoryConversation(turn("s1", "I live in Paris.", "2026-01-01T09:00:00Z"), { store: memory, factWriter });
    await ingestMemoryConversation(turn("s2", "I moved to Lyon.", "2026-03-01T09:00:00Z"), { store: memory, factWriter });
    expect(complete).toHaveBeenCalledTimes(2);
    const agent: AgentSpec = { id: "e2e", name: "E2E", instructions: "Answer.", model: "unused",
      memory: { enabled: true, scopes: ["session"], topK: 10, retrieval: { mode: "keyword" } } };
    const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "tenant", agent };
    const input = { input: "Where does Ari live now?" };
    const on = await assembleContextPack({ memory, agent, context, input, options: { derivedNotes: true } as ContextAssemblyOptions });
    const prompt = renderContextPack(on);
    expect(prompt).toContain(NOTES_HEADER);
    const note = prompt.slice(prompt.indexOf(NOTES_HEADER));
    expect(note).toMatch(/Ari residence\.city: Paris \(from 2026-01-01, \[mem:[^\]]+\]\) -> Lyon \(from 2026-03-01, \[mem:[^\]]+\]\)/);
    const off = await assembleContextPack({ memory, agent, context, input });
    expect(renderContextPack(off)).not.toContain(NOTES_HEADER);
  });
});
