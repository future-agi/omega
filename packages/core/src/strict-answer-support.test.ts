import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, createContextVersionRecord, type ContextAssemblyOptions } from "./contexts.js";
import type { AgentSpec, MemoryQuery, MemoryRetrievalPolicy, RuntimeContext } from "./types.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const contents = ["Caroline researched adoption agencies.", "Melanie went camping."];
const swapped = "What did Melanie research?";
const evidence = { answerFromRecalledEvidence: true, currentDate: false } as const;

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture(searchContents: (query: MemoryQuery) => readonly string[] = () => contents) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(timestamp));
  const memory = new InMemoryMemoryStore({ embedder: null });
  vi.spyOn(memory, "search").mockImplementation(async (query) => searchContents(query).map((content, index) => ({
    record: { id: `fixture-${index}`, scope: "user" as const, ownerId: "user", content, tags: [], importance: 1,
      createdAt: timestamp, updatedAt: timestamp },
    score: 1 - index / 10
  })));
  return assembleWith(memory);
}

function assembleWith(memory: InMemoryMemoryStore) {
  return async (options: ContextAssemblyOptions, question = swapped, retrieval: MemoryRetrievalPolicy = {}) => {
    const agent: AgentSpec = { id: "strict-support", name: "Strict support", instructions: "Answer the question.", model: "unused",
      memory: { enabled: true, scopes: ["user"], topK: 2, retrieval } };
    const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "session", userId: "user", agent };
    const pack = await assembleContextPack({ memory, agent, context, input: { input: question, userId: "user" }, options });
    const record = createContextVersionRecord({ pack, agent, context, capture: "rendered" });
    return { pack, record, prompt: renderContextPack(pack) };
  };
}

describe("strict answer support in product context assembly", () => {
  it("CORE_PRODUCT_PATH: both flags ground a swapped person and record the decision without dropping evidence", async () => {
    const assemble = fixture();
    const strict = { ...evidence, strictAnswerSupport: true };
    const off = await assemble({ ...strict, answerFromRecalledEvidence: false });
    expect(off).toEqual(await assemble({ answerFromRecalledEvidence: false, currentDate: false }));
    expect(off.pack.answerPolicy).toBeUndefined();

    const { pack, record, prompt } = await assemble(strict);
    expect(pack.entries.map(({ record }) => record.content)).toEqual(contents);
    expect(pack.answerPolicy).toContain("answerPolicyGate: grounded-no-support");
    expect(prompt).toContain("If the memories do not contain the answer, say exactly: no information available.");
    expect(record.version.answerPolicy).toBe(pack.answerPolicy);
    expect(record.rendered).toBe(prompt);
    expect(record.rendered).toContain("answerPolicyGate: grounded-no-support");
    expect(record.contextVersionId).toBe(pack.version.id);

    const supported = await assemble(strict, "What did Caroline research?");
    expect(supported.record.version.answerPolicy).toContain("answerPolicyGate: evidence");
  });

  it("913e-3: without an assembly override, a strict getter preserves the search query, rendered prompt and stored record", async () => {
    const answerKey = "answerFromRecalledEvidence";
    const search = vi.fn((query: MemoryQuery) => {
      const answer = Object.getOwnPropertyDescriptor(query.retrieval ?? {}, answerKey);
      return answer?.value === true ? contents : [];
    });
    const assemble = fixture(search);
    const policy = () => Object.defineProperty({ mode: "keyword" } as const, answerKey, { value: true, enumerable: false });
    const getter = vi.fn(() => { throw new Error("strictAnswerSupport getter ran"); });
    const options = { currentDate: false } as const;
    const omitted = await assemble(options, swapped, policy());
    const accessor = await assemble(options, swapped, Object.defineProperty(policy(), "strictAnswerSupport", {
      enumerable: true, get: getter
    }));

    expect(getter).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledTimes(2);
    // Ordinary deep equality cannot see the non-enumerable evidence flag or its attributes.
    const queries = search.mock.calls.map(([{ retrieval, ...rest }]) => ({
      ...rest, retrieval: Object.getOwnPropertyDescriptors(retrieval ?? {})
    }));
    expect(queries[0]?.retrieval[answerKey]).toMatchObject({ value: true, enumerable: false });
    expect(queries[1]).toStrictEqual(queries[0]);
    expect(omitted.pack.entries.map(({ record }) => record.content)).toEqual(contents);
    expect(omitted.record.rendered).toBe(omitted.prompt);
    expect(omitted.record.version.answerPolicy).toContain("answerPolicyGate: evidence");
    expect(accessor).toStrictEqual(omitted);
  });

  it("STRICT-OFF-CORE: search receives the original policy with its inherited mode and own inactive flag intact", async () => {
    const proto = { mode: "exact" } as const;
    const policy: MemoryRetrievalPolicy = Object.create(proto);
    const observations: unknown[] = [];
    const assemble = fixture(({ retrieval }) => {
      observations.push([retrieval === policy, Object.getPrototypeOf(retrieval!), retrieval?.mode, Object.hasOwn(retrieval!, "strictAnswerSupport")]);
      return retrieval?.mode === "exact" ? contents : [];
    });
    const baseline = await assemble({}, swapped, policy);
    Object.defineProperty(policy, "strictAnswerSupport", { value: false, enumerable: true });
    const off = await assemble({}, swapped, policy);

    // An exotic prototype (neither Object.prototype nor null) is passed through unchanged with own false,
    // so internal slots survive; only plain policies get the key-for-key copy (see R5-OFF-QUERY-SHAPE).
    expect(observations).toStrictEqual([[true, proto, "exact", false], [true, proto, "exact", true]]);
    expect(off).toStrictEqual(baseline);
  });

  it("R5-OFF-QUERY-SHAPE: a recall callback keyed on the serialized policy sees omitted and own false alike", async () => {
    const keys: string[] = [];
    let expected: string | undefined;
    const assemble = fixture(({ retrieval }) => {
      const key = JSON.stringify(retrieval);
      keys.push(key);
      expected ??= key;
      return key === expected ? contents : [];
    });
    const policy = () => ({ mode: "keyword", includeDiagnostics: true }) as const;
    const omitted = await assemble({}, swapped, policy());
    const off = await assemble({}, swapped, { ...policy(), strictAnswerSupport: false });
    expect(keys).toEqual([keys[0], keys[0]]);
    expect(omitted.pack.entries.map(({ record }) => record.content)).toEqual(contents);
    expect(off).toStrictEqual(omitted);
  });

  it("R5-OFF-QUERY-SHAPE: a frozen policy with own false stays frozen for recall", async () => {
    const frozen: boolean[] = [];
    const assemble = fixture(({ retrieval }) => { frozen.push(Object.isFrozen(retrieval)); return contents; });
    const omitted = await assemble({}, swapped, Object.freeze({ mode: "keyword" }));
    const off = await assemble({}, swapped, Object.freeze({ mode: "keyword", strictAnswerSupport: false }));
    expect(frozen).toEqual([true, true]);
    expect(off).toStrictEqual(omitted);
  });

  it("STRICT-OFF-CORE: an own false preserves a strategy getter's mode change for the scorer", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null });
    const assemble = assembleWith(memory);
    const query = "lilac lantern";
    for (const content of [query, "lilac vase"]) {
      await memory.put({ scope: "user", ownerId: "user", content, tags: [], importance: 1 });
    }
    const makePolicy = () => ({
      mode: "keyword" as "keyword" | "exact",
      get strategy(): "off" { this.mode = "exact"; return "off"; }
    });
    const baseline = await assemble({}, query, makePolicy());
    const off = await assemble({}, query, Object.assign(makePolicy(), { strictAnswerSupport: false }));
    expect(baseline.pack.entries.map(({ record }) => record.content)).toEqual([query]);
    expect(off.pack.entries.map(({ record }) => record.content)).toEqual([query]);
  });

  it("R6-OFF-COPY-LOSES-INTERNAL-SLOTS: a class-instance policy with a private-backed getter and own false behaves like omitted", async () => {
    class PrivatePolicy {
      #mode: "exact" = "exact";
      get mode(): "exact" { return this.#mode; }
    }
    const assemble = fixture(({ retrieval }) => retrieval?.mode === "exact" ? contents : []);
    const baseline = await assemble({}, swapped, new PrivatePolicy());
    const off = await assemble({}, swapped, Object.assign(new PrivatePolicy(), { strictAnswerSupport: false }));
    expect(baseline.pack.entries.map(({ record }) => record.content)).toEqual(contents);
    expect(off).toStrictEqual(baseline);
  });

  it("STRICT-OFF-CORE-CLONE: cloning a query with an inherited mode getter still recalls entries with own false", async () => {
    const getter = vi.fn(() => "exact");
    const policy = Object.assign(Object.create(Object.defineProperty({}, "mode", { get: getter })), { includeDiagnostics: true });
    const assemble = fixture(query => structuredClone(query).retrieval?.includeDiagnostics ? contents : []);
    const baseline = await assemble({}, swapped, policy);
    Object.defineProperty(policy, "strictAnswerSupport", { value: false, enumerable: true });
    const off = await assemble({}, swapped, policy);
    expect(baseline.pack.entries.map(({ record }) => record.content)).toEqual(contents);
    expect(off).toStrictEqual(baseline);
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(["own", "inherited"] as const)("STRICT-OFF-CORE: search defers the %s mode getter and reads it with the policy receiver", async (location) => {
    const events: string[] = [];
    const modes = new WeakMap<object, "exact">();
    const proto = {};
    const policy: MemoryRetrievalPolicy = Object.create(proto);
    modes.set(policy, "exact");
    Object.defineProperty(location === "own" ? policy : proto, "mode", {
      get(this: object) { events.push("mode"); return modes.get(this); }
    });
    const strictGetter = vi.fn(() => { throw new Error("strict getter ran"); });
    const assemble = fixture(({ retrieval }) => {
      events.push("search");
      const mode = retrieval?.mode;
      events.push(String(mode));
      return mode === "exact" ? contents : [];
    });
    const baseline = await assemble({}, swapped, policy);
    Object.defineProperty(policy, "strictAnswerSupport", { enumerable: true, get: strictGetter });
    const off = await assemble({}, swapped, policy);

    expect(strictGetter).not.toHaveBeenCalled();
    expect(events).toEqual(["search", "mode", "exact", "search", "mode", "exact"]);
    expect(off).toStrictEqual(baseline);
  });

  it("OFF_BYTE_IDENTICAL: false, inherited and accessor flags preserve the subject-only prompt and context IDs", async () => {
    const assemble = fixture();
    const legacy = await assemble(evidence);
    expect(legacy.record.version.answerPolicy).toContain("answerPolicyGate: evidence");
    const getter = vi.fn(() => { throw new Error("strictAnswerSupport getter ran"); });
    const inherited = Object.assign(Object.create({ strictAnswerSupport: true }), evidence);
    const accessor = Object.defineProperty({ ...evidence }, "strictAnswerSupport", { enumerable: true, get: getter });
    const disabled = { ...evidence, strictAnswerSupport: false };
    for (const options of [disabled, inherited, accessor]) expect(await assemble(options)).toEqual(legacy);
    // An assembly override copies the agent's retrieval policy before search. That copy must
    // not read a strict getter, even if the assembly options themselves omit the strict flag.
    expect(await assemble(evidence, swapped, accessor)).toEqual(legacy);
    expect(getter).not.toHaveBeenCalled();
  });
});
