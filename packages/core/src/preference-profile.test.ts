// D3 part 2: opt-in `preferenceProfile` (assembly option and retrieval policy key). Evidence class: deterministic fixtures, a
// mocked store search returning preference records that carry conversation-fact metadata; no model call.
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import type { AgentSpec, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, RuntimeContext } from "./types.js";

const NOTES_HEADER = "Derived notes (computed from the records above; verify against them)";
const timestamp = "2026-01-01T00:00:00.000Z";
vi.mock("./id.js", () => ({ createId: (prefix: string) => `${prefix}_x`, nowIso: () => "2026-01-01T00:00:00.000Z" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function pref(id: string, attr: string, object: string, day: string): MemoryRecord {
  return { id, scope: "user", ownerId: "user", kind: "preference", content: `Alice prefers ${object} for ${attr}.`, tags: [], importance: 1,
    createdAt: timestamp, updatedAt: timestamp,
    metadata: { source: { conversationId: "c", sessionId: `s-${id}`, timestamp: `${day}T10:00:00.000Z` },
      fact: { version: "conversation-fact/v1", subject: "Alice", relation: `state:${attr}`, object, event: false, negated: false, assertionStatus: "asserted",
        sourceSpans: [{ recordId: `u-${id}`, turnId: "t", start: 4, end: 22, quote: "q" }] } } } as unknown as MemoryRecord;
}
const RECORDS = [pref("p1", "cuisine", "italian", "2026-01-05"), pref("p2", "cuisine", "thai", "2026-03-05"), pref("p3", "drink", "tea", "2026-02-05")];

function fixture(search: (query: MemoryQuery) => void = () => undefined) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(timestamp));
  const memory = new InMemoryMemoryStore({ embedder: null });
  vi.spyOn(memory, "search").mockImplementation(async (query) => { search(query); return RECORDS.map((record, i) => ({ record, score: 1 - i / 10 })); });
  return async (options?: ContextAssemblyOptions, retrieval: MemoryRetrievalPolicy = {}) => {
    const agent: AgentSpec = { id: "profile", name: "Profile", instructions: "Answer.", model: "unused", memory: { enabled: true, scopes: ["user"], topK: 3, retrieval } };
    const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "session", userId: "user", agent };
    const pack = await assembleContextPack({ memory, agent, context, input: { input: "What does Alice like?", userId: "user" }, ...(options === undefined ? {} : { options }) });
    return { pack, prompt: renderContextPack(pack) };
  };
}
const asOptions = (value: unknown) => value as ContextAssemblyOptions;
const asPolicy = (value: unknown) => value as MemoryRetrievalPolicy;

describe("preferenceProfile (D3 part 2)", () => {
  it("agent retrieval.preferenceProfile true adds profile lines to the derived section", async () => {
    const assemble = fixture();
    // W-ON-1: an assembly-only policy gets the default profile (derivedNotes on); pin derivedNotes false to keep "profile only".
    const profileOnly = (await assemble(undefined, asPolicy({ preferenceProfile: true, derivedNotes: false }))).prompt;
    expect(profileOnly).toContain(NOTES_HEADER);
    expect(profileOnly.indexOf(NOTES_HEADER)).toBeGreaterThan(profileOnly.indexOf("Alice prefers thai for cuisine."));
    expect(profileOnly).toContain("Alice preferences: cuisine: thai (from 2026-03-05, [mem:p2], spans u-p2@4-22); drink: tea (from 2026-02-05, [mem:p3], spans u-p3@4-22)");
    // With derivedNotes on, the cuisine timeline D2 already shows is not repeated; the drink value still is.
    const both = (await assemble(asOptions({ derivedNotes: true }), asPolicy({ preferenceProfile: true }))).prompt;
    expect(both).toContain("Alice cuisine: italian (from 2026-01-05, [mem:p1]) -> thai (from 2026-03-05, [mem:p2])");
    expect(both).toContain("Alice preferences: drink: tea (from 2026-02-05, [mem:p3], spans u-p3@4-22)");
    expect(both).not.toContain("preferences: cuisine");
  });

  describe("profile OFF golden (derivedNotes on and off), getter never run", () => {
    const variants: ReadonlyArray<readonly [string, () => ContextAssemblyOptions]> = [
      ["own false", () => asOptions({ preferenceProfile: false })],
      ["own string \"true\"", () => asOptions({ preferenceProfile: "true" })],
      ["inherited true", () => Object.create({ preferenceProfile: true }) as ContextAssemblyOptions],
      ["own number 1", () => asOptions({ preferenceProfile: 1 })]
    ];
    for (const notes of [false, true]) {
      for (const [name, make] of variants) {
        it(`${name} with derivedNotes ${notes}: pack, rendered context and version equal omitted`, async () => {
          const assemble = fixture();
          const base = notes ? { derivedNotes: true } : {};
          const omitted = await assemble(asOptions(base)), variant = await assemble(Object.assign(make(), base));
          expect(variant.pack).toEqual(omitted.pack);
          expect(variant.prompt).toBe(omitted.prompt);
          expect(variant.pack.version).toEqual(omitted.pack.version);
          expect(variant.prompt).not.toContain("preferences:");
        });
      }
    }
    it("an accessor (option or policy) is never invoked and equals omitted", async () => {
      const assemble = fixture();
      const getter = vi.fn(() => { throw new Error("preferenceProfile getter ran"); });
      const omitted = await assemble();
      const viaOption = await assemble(Object.defineProperty({}, "preferenceProfile", { enumerable: true, get: getter }) as ContextAssemblyOptions);
      const viaPolicy = await assemble(undefined, Object.defineProperty({}, "preferenceProfile", { enumerable: true, get: getter }) as MemoryRetrievalPolicy);
      // W-ON-1: an assembly-only policy gets the default profile (profile on); the ignored accessor must equal that default, not the {} policy.
      const profileDefault = await assemble(undefined, asPolicy({ preferenceProfile: undefined }));
      expect(getter).not.toHaveBeenCalled();
      expect(viaOption.prompt).toBe(omitted.prompt);
      expect(viaPolicy.prompt).toBe(profileDefault.prompt);
    });
  });

  it("preferenceProfile never reaches a store query; assembly-only keeps RTL2", async () => {
    const queries: MemoryQuery[] = [];
    const assemble = fixture((q) => queries.push(q));
    await assemble(asOptions({ preferenceProfile: true }), asPolicy({ preferenceProfile: true }));
    expect(queries).toHaveLength(1);
    expect(JSON.stringify(queries[0])).not.toContain("preferenceProfile");
    // W-ON-1: the default recall is now the full product profile; assembly-only keys other than the answer flag stay out of it.
    expect(queries[0]!.retrieval).toMatchObject({ mode: "hybrid", gistRescue: true, rankFusion: "rrf" });
    for (const key of ["derivedNotes", "preferenceProfile", "jointAnswerSupport", "preferenceAnswerContract", "budgetFirstRecall"]) {
      expect(queries[0]!.retrieval).not.toHaveProperty(key);
    }
  });
});
