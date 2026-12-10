import { expect, it, vi } from "vitest";
import { admittedMemoryRecords, InMemoryMemoryStore, memoryCallerQuery, searchAdmittedMemory, searchMemoryRecords } from "../stores/memory.js";
import { explainMemoryRecall, formatMemoryRecallExplanation } from "../memory-explain.js";
import { predicatePairCaller } from "../stores/memory-tenant-gate.js";
import { buildAnswerPrompt } from "../eval/answering.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";
import { planMemoryRetrieval } from "./plan.js";
import { coverMemoryQueryFacets, mixMemoryQueryCandidates, planMemoryQueryVariants } from "./query-variants.js";

// This intersection lets the tests-only RED collect against the unmodified public type.
type PairPolicy = MemoryRetrievalPolicy & { readonly predicatePairRecall?: boolean };
const text = "How long between Ada starting pottery and joining choir?";
const now = "2026-01-01T00:00:00.000Z";
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
const bytes = (value: unknown) => JSON.stringify(value);
const base: MemoryRetrievalPolicy = {
  mode: "hybrid", strategy: "auto", boundedQueryVariants: "fast", includeDiagnostics: true,
  keywordWeight: 0.1, importanceWeight: 10, recencyWeight: 0, entityWeight: 0, tagWeight: 0,
  exactPhraseWeight: 0, kindBoosts: {}, minScore: 0.1, termSpecificity: false, rankResolution: false,
  joinCompletion: false, replyPromotion: false, lexicalAssociation: false, legInterleave: false,
  rankFusion: false, gistRescue: false, gistBlend: false, contextKeys: false,
  selectionRerank: "off", answerTimeSelection: false, queryCenteredWindow: false,
  conversationFactValidity: "off"
};
function policy(descriptor?: PropertyDescriptor, inherited = false, strategy: "auto" | "off" = "auto"): PairPolicy {
  const out = Object.create(inherited ? { predicatePairRecall: true } : Object.prototype) as PairPolicy;
  Object.defineProperties(out, Object.getOwnPropertyDescriptors(base));
  Object.defineProperty(out, "strategy", { value: strategy, enumerable: true, configurable: true });
  if (descriptor !== undefined) Object.defineProperty(out, "predicatePairRecall", descriptor);
  return out;
}
const on = () => policy({ value: true, enumerable: true });
const query = (retrieval: MemoryRetrievalPolicy): MemoryQuery => ({ text, scopes: ["workspace"], workspaceId: "w", now, limit: 2, retrieval });
const raw = (id: string, content: string, score = 10, metadata: NonNullable<MemoryRecord["metadata"]> = {}): MemorySearchResult => ({
  record: { id, scope: "workspace", workspaceId: "w", content, tags: [], importance: 0,
    createdAt: now, updatedAt: now, metadata }, score
});
function speakerMetadata(content: string, turnIndex: number, id = "Ada") {
  return { source: { version: "conversation-raw/v1", conversationId: "c", sessionId: "s", turnId: String(turnIndex), turnIndex,
    role: "user", speaker: id, participants: [{ id, name: id }], start: 0, end: content.length } };
}
function fixtureStore(mapped = false) {
  const store = new InMemoryMemoryStore({ embedder: null, selector: null, graph: false, lexical: false, vectorSource: null });
  let turnIndex = 0;
  const put = (content: string, importance: number, workspaceId = "w") => store.put({ scope: "workspace", workspaceId, content, importance, tags: [],
    ...(mapped ? { metadata: speakerMetadata(content, turnIndex++) } : {}) });
  return { store, put };
}
async function fixture() {
  const { store, put } = fixtureStore();
  const pottery = await put("Ada started pottery in 2020. Choir brochure.", 0.95);
  const repeated = await put("Ada started pottery in 2020. Choir timetable.", 0.94);
  const wrong = await put("Bora joined choir in 2021. Ada listened.", 0.93);
  const choir = await put("Ada joined choir in 2021.", 0.92);
  return { store, put, pottery, repeated, wrong, choir };
}

it("plans two distinct operands for one subject but leaves quoted and negated conjunctions alone", () => {
  const enabled = { boundedQueryVariants: "fast", predicatePairRecall: true } satisfies PairPolicy;
  const absent = { boundedQueryVariants: "fast" } as const;
  const plan = planMemoryQueryVariants(text, enabled)!;
  expect(plan?.variants).toEqual(["ada starting pottery", "ada joining choir"]);
  expect(plan.original).toBe(text);
  expect(plan.subjects).toEqual(["Ada"]);
  expect(plan.facets).toEqual([
    { id: "operand:0", terms: ["starting", "pottery"] },
    { id: "operand:1", terms: ["joining", "choir"] }
  ]);
  expect(plan.topicTerms).toEqual(["starting", "pottery", "joining", "choir"]);
  const quotas = (p: typeof plan) => [p.poolSize, p.rawQuota, p.factQuota, p.variantQuota];
  for (const boundedQueryVariants of ["fast", "quality"] as const) {
    const control = planMemoryQueryVariants(text, { boundedQueryVariants })!;
    const active = planMemoryQueryVariants(text, { boundedQueryVariants, predicatePairRecall: true } as PairPolicy)!;
    expect(quotas(active)).toEqual(quotas(control));
    expect(quotas(active)).toEqual(boundedQueryVariants === "fast" ? [50, 20, 20, 10] : [100, 40, 40, 20]);
  }
  for (const limited of [
    { selectionRerank: "deterministic-v1", selectionRerankPool: 31 },
    { answerTimeSelection: true, selectionPool: 23 }
  ] as const) {
    expect(quotas(planMemoryQueryVariants(text, { ...enabled, ...limited })!))
      .toEqual(quotas(planMemoryQueryVariants(text, { ...absent, ...limited })!));
  }
  for (const declined of [
    'How long between Ada starting "pottery" and joining choir?',
    "How long between Ada starting 'pottery' and joining choir?",
    "How long between Ada not starting pottery and joining choir?",
    "How long between Ada starting pottery and not joining choir?",
    "How long between Ada starting pottery and starting pottery?",
    "How long between Ada joining choirs and joining choir?",
    "How long between She starting pottery and joining choir?",
    "How long between Her starting pottery and joining choir?",
    "How long between Ada And Bora starting pottery and joining choir?",
    "How long between Ada starting pottery and?",
    "How long between starting pottery and joining choir?",
    "How long between Ada starting pottery and Bora joining choir?",
    "How long between Ada starting pottery and joining choir and visiting museums?",
    "How long between Ada starting pottery last year and joining choir?",
    "How long between Ada starting pottery and joining choir yesterday?",
    "How long between Ada starting pottery recently and joining choir?",
    "How long between Ada starting pottery and joining choir annually?",
    "How long between Ada starting pottery and joining choir monday?",
    "How long between Ada starting pottery in May and joining choir?",
    "How long between Ada starting pottery and joining choir in 2020?",
    "How long between Ada starting pottery and joining choir on 2020-01-01?",
    "When did Ada start and finish the pottery course?",
    "Where was Ada on 2023-10-03?",
    "When did TASK-QZ19 start?", "x".repeat(4097)
  ]) expect(planMemoryQueryVariants(declined, enabled), declined).toEqual(planMemoryQueryVariants(declined, absent));
  for (const control of [{}, { boundedQueryVariants: "off" }, { boundedQueryVariants: "fast", mode: "exact" }] as const) {
    expect(planMemoryQueryVariants(text, { ...control, predicatePairRecall: true } as PairPolicy)).toEqual(planMemoryQueryVariants(text, control));
  }
  const intervalPolicy = { answerFromRecalledEvidence: true, boundedQueryVariants: "fast" } as const;
  const intervalQuery = "Which museums did Ada visit last month?";
  expect(planMemoryQueryVariants(intervalQuery, { ...intervalPolicy, predicatePairRecall: true } as PairPolicy, undefined, { now }))
    .toEqual(planMemoryQueryVariants(intervalQuery, intervalPolicy, undefined, { now }));
  expect(planMemoryQueryVariants("How long between Zuri Lane learning weaving and visiting museums?", enabled)?.variants)
    .toEqual(["zuri lane learning weaving", "zuri lane visiting museums"]);
  expect(planMemoryQueryVariants("How long between Will learning weaving and visiting museums?", enabled)?.variants)
    .toEqual(["will learning weaving", "will visiting museums"]);
  for (const qualifier of ["tonight", "this semester"]) {
    for (const declined of [
      `How long between Ada starting pottery ${qualifier} and joining choir?`,
      `How long between Ada starting pottery and joining choir ${qualifier}?`
    ]) expect.soft(planMemoryQueryVariants(declined, enabled), declined).toEqual(planMemoryQueryVariants(declined, absent));
  }
  const spaced = "How long between Zuri  Lane starting pottery and joining choir?";
  expect.soft(planMemoryQueryVariants(spaced, enabled)?.subjects, "normalize multiword subject whitespace").toEqual(["Zuri Lane"]);
});

it("serves pottery and choir at fixed k without crediting a wrong subject or a hidden record", async () => {
  const { store, put, pottery, repeated, wrong, choir } = await fixture();
  const off = await store.search(query(policy()));
  expect(ids(off)).toEqual([pottery.id, repeated.id]);
  const active = await store.search(query(on()));
  expect(ids(active)).toEqual([pottery.id, choir.id]);
  expect(query(on()).limit).toBe(2);
  const baseline = await store.search({ ...query(policy()), limit: 50 });
  const byId = new Map(baseline.map((row) => [row.record.id, row]));
  expect(byId.get(wrong.id)!.signals!.matchedTokens).toEqual(byId.get(choir.id)!.signals!.matchedTokens);
  expect(byId.get(wrong.id)!.score - byId.get(choir.id)!.score).toBeCloseTo(0.1);
  for (const row of active) expect(row.score).toBe(byId.get(row.record.id)!.score);
  const hidden = await put("Ada joined choir in 2021.", 1, "hidden");
  expect(bytes(await store.search(query(on())))).toBe(bytes(active));
  expect(ids(active)).not.toContain(hidden.id);

  const plan = planMemoryQueryVariants(text, on())!;
  // Cover the literal joining token too, so rejected rows cannot win by ordinary novelty.
  const a = raw("a", "Ada started pottery. Choir brochure for joining.", 10);
  const a2 = raw("a2", "Ada started pottery. Choir timetable for joining.", 9.9);
  const b = raw("b", "Ada joined choir.", 9.7);
  const foil = raw("foil", "Bora joined choir. Ada listened.", 9.8);
  const rejected = [
    foil, raw("label-third", "Ada: Bora joined choir."),
    raw("prefix", "Ada Lane joined choir."), raw("mention", "Bora told Ada about joining choir."),
    raw("negative", "Ada never joined choir."), raw("not", "Ada did not join choir."),
    raw("quote", 'Bora said "Ada joined choir."'), raw("modal", "Ada might join choir."),
    raw("conflict", "Ada: I joined choir.", 10, { source: { speaker: "Bora" } }),
    raw("conflict-reverse", "Bora: I joined choir.", 10, { source: { speaker: "Ada" } }),
    raw("prefix-speaker", "Ada Lane: I joined choir."), raw("unattributed", "I joined choir."),
    raw("conditional", "Ada joined choir if pottery failed."), raw("question", "Ada joined choir?"),
    raw("retraction", "Ada joined choir. Not really."), raw("uncertain", "Ada joined choir; perhaps."),
    raw("longer-object", "Ada joined choir members."), raw("split-sentence", "Ada joined. Choir."),
    raw("negated-fact", "Ada joined choir.", 10, { fact: { negated: true } }),
    raw("planned-fact", "Ada joined choir.", 10, { fact: { assertionStatus: "planned" } })
  ];
  const first = raw("first", "Ada: I joined choir.", 9.7, { source: { speaker: "Ada" } });
  const declared = raw("declared", "I joined choir.", 9.7, { source: { speaker: "Ada" } });
  const nominated = mixMemoryQueryCandidates([], [a, b, first, declared, ...rejected], plan);
  expect(new Set(ids(nominated))).toEqual(new Set(["a", "b", "first", "declared"]));
  expect(nominated.find((row) => row.record.id === "a")!.signals!.boundedVariant).toMatchObject({ legs: ["variant-1"] });
  for (const id of ["b", "first", "declared"]) {
    expect(nominated.find((row) => row.record.id === id)!.signals!.boundedVariant).toMatchObject({ legs: ["variant-2"] });
  }
  expect(ids(coverMemoryQueryFacets([a, a2, foil, b], plan)).slice(0, 2)).toEqual(["a", "b"]);
  // Refusing operand credit is not a visibility filter: base candidates stay in the pool.
  expect(ids(mixMemoryQueryCandidates([a, foil], [a, foil], plan))).toContain("foil");
  expect(ids(coverMemoryQueryFacets([a, a2, { ...b, score: 0.1 }], plan)).slice(0, 2)).toEqual(["a", "a2"]);
  for (const doubtful of rejected) {
    const row = { ...doubtful, score: 9.8 };
    expect(ids(coverMemoryQueryFacets([a, a2, row, b], plan)).slice(0, 2), doubtful.record.id).toEqual(["a", "b"]);
  }
  const group = { anchorId: "split-name", recordIds: ["split-name", "split-verb", "split-object"] };
  const split = [raw("split-name", "Ada", 9.8), raw("split-verb", "joined", 9.8), raw("split-object", "choir", 9.8)]
    .map((row) => ({ ...row, dialogueGroup: group }));
  expect(ids(mixMemoryQueryCandidates([], split, plan))).toEqual([]);
  expect(ids(coverMemoryQueryFacets([a, a2, ...split, b], plan)).slice(0, 2)).toEqual(["a", "b"]);
  const wrongGroup = { anchorId: "name", recordIds: ["name", "other-event"] };
  const wrongMembers = [raw("name", "Ada listened.", 9.8), raw("other-event", "Bora joined choir.", 9.8)]
    .map((row) => ({ ...row, dialogueGroup: wrongGroup }));
  expect(ids(coverMemoryQueryFacets([a, a2, ...wrongMembers, b], plan)).slice(0, 2)).toEqual(["a", "b"]);

  // Soft assertions expose all review regressions in the same RED run without adding a fourth test.
  for (const doubtful of [
    raw("contracted-retraction", "Ada joined choir. Actually, that didn't happen.", 9.8),
    raw("curly-contracted-retraction", "Ada joined choir. Actually, that didn’t happen.", 9.8),
    raw("wrapped-longer-object", "Ada joined choir\nmembers for lunch.", 9.8)
  ]) {
    expect.soft(ids(mixMemoryQueryCandidates([], [doubtful], plan)), `${doubtful.record.id}: nomination`).toEqual([]);
    expect.soft(ids(coverMemoryQueryFacets([a, a2, doubtful, b], plan)).slice(0, 2), `${doubtful.record.id}: coverage`).toEqual(["a", "b"]);
  }
  for (const name of ["Zuri  Lane", "Zuri\tLane"]) {
    const spacedPlan = planMemoryQueryVariants(`How long between ${name} starting pottery and joining choir?`, on())!;
    const head = raw("spaced-head", "Zuri Lane started pottery. Choir brochure for joining.", 10);
    const repeat = raw("spaced-repeat", "Zuri Lane started pottery. Choir timetable for joining.", 9.9);
    for (const positive of [
      raw("spaced-claim", "Zuri Lane joined choir.", 9.7),
      raw("wrapped-claim", "Zuri  Lane joined\nchoir.", 9.7),
      raw("spaced-label", "Zuri  Lane: I joined choir.", 9.7, { source: { speaker: "Zuri Lane" } }),
      raw("spaced-declared", "I joined choir.", 9.7, { source: { speaker: "Zuri  Lane" } })
    ]) {
      const label = `${JSON.stringify(name)} / ${positive.record.id}`;
      expect.soft(ids(mixMemoryQueryCandidates([], [positive], spacedPlan)), `${label}: nomination`).toEqual([positive.record.id]);
      expect.soft(ids(coverMemoryQueryFacets([head, repeat, positive], spacedPlan)).slice(0, 2), `${label}: coverage`)
        .toEqual(["spaced-head", positive.record.id]);
    }
  }
});

it("PPR-QUESTION-FORM: binds I to the caller and keeps doing pottery distinct from starting it at k=2", async () => {
  const { store, put } = fixtureStore(true);
  const choir = await put("Ada joined the choir in 2021. Pottery brochure.", 0.98);
  const repeated = await put("Ada: I joined the choir in 2021. Pottery timetable.", 0.97);
  const started = await put("Ada started pottery in 2018.", 0.95);
  const did = await put("Ada did pottery in 2020.", 0.94);
  const firstPerson = "Did I do pottery before or after joining the choir?";
  const named = "How long between Ada starting pottery and joining the choir?";
  for (const [question, premise] of [[firstPerson, did], [named, started]] as const) {
    const request = { ...query(policy()), text: question, ...(question === firstPerson ? { ownerId: "Ada" } : {}) };
    expect(ids(await store.search(request)), question).toEqual([choir.id, repeated.id]);
    const page = await store.search({ ...request, retrieval: on() });
    expect.soft(ids(page).sort(), question).toEqual([choir.id, premise.id].sort());
  }

  // The same visible records (even a labelled speaker) cannot identify the caller.
  const unbound = { ...query(policy()), text: firstPerson };
  const legacy = bytes(await store.search(unbound));
  expect(bytes(await store.search({ ...unbound, retrieval: on() }))).toBe(legacy);
  const inherited = Object.assign(Object.create({ ownerId: "Ada" }), unbound, { retrieval: on() });
  expect(bytes(await store.search(inherited))).toBe(legacy);
  const ambiguous = { ...query(policy()), ownerId: "Ada", text: "Did I do pottery before or after joining the choir and visiting museums?" };
  expect(bytes(await store.search({ ...ambiguous, retrieval: on() }))).toBe(bytes(await store.search(ambiguous)));
});

it("PPR-FOIL-HEAD: replaces a rank-one wrong subject with both same-subject premises without changing scores or k", async () => {
  const { store, put, pottery, choir } = await fixture();
  const foil = await put("Bora joined choir in 2021. Ada listened to pottery news.", 1);
  const request = query(policy());
  expect(ids(await store.search(request))).toEqual([foil.id, pottery.id]);
  const baseline = await store.search({ ...request, limit: 50 });
  const scores = new Map(baseline.map((row) => [row.record.id, row.score]));
  const page = await store.search({ ...request, retrieval: on() });
  expect(page).toHaveLength(2);
  expect(ids(page).sort()).toEqual([pottery.id, choir.id].sort());
  for (const row of page) expect(row.score).toBe(scores.get(row.record.id));
});

it("PPR-QUESTION-FORM: backend admission carries the original caller binding, not a copied owner value", async () => {
  const { store, put } = fixtureStore(true);
  const first = await put("Ada joined the choir in 2021. Pottery brochure.", 0.98);
  const duplicate = await put("Ada: I joined the choir in 2021. Pottery timetable.", 0.97);
  const did = await put("Ada did pottery in 2020.", 0.94);
  const records = await store.list();
  const request = { ...query(on()), text: "Did I do pottery before or after joining the choir?" };
  const search = async (given: MemoryQuery) => {
    const admittedQuery = memoryCallerQuery(memoryCallerQuery(given)); // A second admission must not launder the first.
    return ids(await searchAdmittedMemory(records, admittedMemoryRecords(records, admittedQuery), admittedQuery, {}));
  };
  const unchecked = { ...request, ownerId: "Ada" };
  expect(ids(await searchAdmittedMemory(records, admittedMemoryRecords(records, unchecked), unchecked, {}))).toEqual([first.id, duplicate.id]);
  expect(await search(request)).toEqual([first.id, duplicate.id]);
  let reads = 0;
  expect(await search({ ...request, get ownerId() { ++reads; return "Ada"; } })).toEqual([first.id, duplicate.id]);
  expect(reads).toBe(1); // The ordinary tenant gate's snapshot only, never an extra binding read.
  expect((await search({ ...request, ownerId: "Ada" })).sort()).toEqual([first.id, did.id].sort());
});

it("PPR-EXPLAIN-CALLER: diagnostic search keeps original caller eligibility without changing owner admission", async () => {
  const { store } = fixtureStore();
  const put = (content: string, importance: number, ownerId = "Ada") => store.put({ scope: "user", ownerId, content, importance,
    tags: [], metadata: speakerMetadata(content, Math.round(importance * 100), ownerId) });
  const choir = await put("Ada joined the choir in 2021. Pottery brochure.", 0.98);
  const duplicate = await put("Ada joined the choir in 2021. Pottery timetable.", 0.97);
  const pottery = await put("Ada did pottery in 2020.", 0.94);
  const hidden = await put("Bora did pottery in 2020.", 1, "Bora");
  const request = { ...query(on()), text: "Did I do pottery before or after joining the choir?", scopes: ["user"] as const };
  for (const [owner, expected] of [[{ value: "Ada" }, [choir.id, pottery.id]], [{ get: () => "Ada" }, [choir.id, duplicate.id]]] as const) {
    const given = Object.defineProperty({ ...request }, "ownerId", { ...owner, enumerable: true });
    const direct = ids(await store.search(given));
    expect(direct.sort()).toEqual([...expected].sort());
    const report = await explainMemoryRecall(store, given);
    expect(report.admittedCount).toBe(3);
    expect(report.surfaced.map(r => r.recordId)).not.toContain(hidden.id);
    expect(report.surfaced.map(r => r.recordId).sort()).toEqual(direct);
  }
});

it("PPR-STALE-ADMITTED-CALLER: changing the admitted owner drops the cached positive through re-admission", async () => {
  const { store, put } = fixtureStore(true);
  const choir = await put("Ada joined the choir in 2021. Pottery brochure.", 0.98);
  const duplicate = await put("Ada joined the choir in 2021. Pottery timetable.", 0.97);
  await put("Ada did pottery in 2020.", 0.94);
  const records = await store.list();
  const checked = memoryCallerQuery({ ...query(on()), text: "Did I do pottery before or after joining the choir?", ownerId: "Ada" });
  expect(predicatePairCaller(checked, true)).toBe("Ada");
  checked.ownerId = "Bora";
  expect.soft(predicatePairCaller(checked, true)).toBeUndefined();
  const again = memoryCallerQuery(checked);
  expect.soft(predicatePairCaller(again, true)).toBeUndefined();
  // The second gate saw an owner mismatch. Replacing its property cannot revive that binding.
  again.ownerId = "Ada";
  expect.soft(predicatePairCaller(again, true)).toBeUndefined();
  expect(ids(await searchAdmittedMemory(records, admittedMemoryRecords(records, again), again, {}))).toEqual([choir.id, duplicate.id]);
});

it("PPR-OFF-LIMIT-GETTER: unchecked backend helper does not add a limit read before the legacy final cut", async () => {
  const { store, pottery, repeated } = await fixture();
  const records = await store.list(), request = query(policy());
  const admitted = admittedMemoryRecords(records, request);
  let reads = 0;
  const changing = { ...request, get limit() { return ++reads <= 4 ? 2 : 1; } };
  expect(ids(await searchAdmittedMemory(records, admitted, changing, {}))).toEqual([pottery.id, repeated.id]);
  expect(reads).toBe(4); // Depth, selector eligibility, original spread, final cut. No extra read for operand packing.
});

it("PPR-FOIL-HEAD: a widened order-preserving selector still serves the two-slot premise pair", async () => {
  const { store, put, pottery, choir } = await fixture();
  await put("Bora joined choir in 2021. Ada listened to pottery news.", 1);
  const records = await store.list();
  const admittedQuery = memoryCallerQuery(query({ ...on(), answerTimeSelection: true, selectionPool: 8 }));
  const select = vi.fn(async () => ({ text: "[m1] [m2]" }));
  const page = await searchAdmittedMemory(records, admittedMemoryRecords(records, admittedQuery), admittedQuery, { selector: { select } });
  expect(select).toHaveBeenCalledOnce();
  expect(page[0]?.selection?.pool).toBeGreaterThan(2);
  expect(ids(page)).toEqual([pottery.id, choir.id]);
});

it("PPR-FOIL-SCORE-THRESHOLD: the best in-pool operand below the old relative floor still displaces the foil", () => {
  const plan = planMemoryQueryVariants(text, on())!;
  const page = [raw("foil", "Bora joined choir.", 1), raw("pottery", "Ada started pottery.", 0.90),
    raw("choir", "Ada joined choir.", 0.80), raw("weaker", "Ada joined choir.", 0.70)];
  expect(ids(coverMemoryQueryFacets(page, plan, 2)).slice(0, 2)).toEqual(["pottery", "choir"]);
  expect(ids(coverMemoryQueryFacets(page, { ...plan, poolSize: 2 }, 2)).slice(0, 2)).toContain("foil");
});

it("forwards only an own data true operand flag through search and explanation", async () => {
  const { store, pottery, repeated, choir } = await fixture();
  const search = vi.spyOn(store, "search"); // Passthrough: explanation must do one real diagnostic re-search.
  const explain = async (value: MemoryRetrievalPolicy) => {
    const calls = search.mock.calls.length;
    const result = await explainMemoryRecall(store, query(value), { now: () => now });
    expect(search.mock.calls.length).toBe(calls + 1);
    const diagnostic = search.mock.calls[calls]![0].retrieval!;
    const descriptor = Object.getOwnPropertyDescriptor(value, "predicatePairRecall");
    if (descriptor !== undefined && Object.hasOwn(descriptor, "value") && descriptor.value === true) {
      expect(Object.getOwnPropertyDescriptor(diagnostic, "predicatePairRecall")?.value).toBe(true);
    } else expect(Object.hasOwn(diagnostic, "predicatePairRecall")).toBe(false);
    return result;
  };
  let reads = 0;
  const inactive = [policy(undefined, true), policy({ value: false, enumerable: true }),
    policy({ value: "true", enumerable: true }), policy({ value: undefined, enumerable: true }),
    policy({ enumerable: true, get() { reads += 1; throw new Error("operand getter must not run"); } })];
  const expectedVariants = ["ada starting pottery", "ada joining choir"];
  expect(planMemoryRetrieval(text, on(), "auto").candidates?.variants).toEqual(expectedVariants);
  const off = policy();
  const offPlan = bytes(planMemoryRetrieval(text, off, "auto"));
  const offRows = await store.search(query(off));
  expect(ids(offRows)).toEqual([pottery.id, repeated.id]);
  const offExplanation = await explain(off);
  // Never serialize the verbatim query echo: doing so would itself invoke a raw caller getter.
  const generated = ({ query: _echo, ...fields }: Awaited<ReturnType<typeof explainMemoryRecall>>) => fields;
  const corpus = (await store.list()).map((record) => ({ id: record.id, text: record.content, sessionId: "fixture" }));
  const question = { id: "pair", text, goldAnswer: "one year", questionType: "elapsed", evidenceIds: [pottery.id, choir.id] };
  const answerOptions = { contextK: 2, ordering: "chronological" as const };
  const offPrompt = buildAnswerPrompt(question, ids(offRows), corpus, answerOptions);
  for (const value of inactive) {
    const plan = planMemoryRetrieval(text, value, "auto");
    expect(Object.hasOwn(plan.policy, "predicatePairRecall")).toBe(false);
    expect(bytes(plan)).toBe(offPlan);
    const rows = await store.search(query(value));
    expect(bytes(rows)).toBe(bytes(offRows));
    const explanation = await explain(value);
    expect(explanation.query.retrieval).toBe(value);
    expect(bytes(generated(explanation))).toBe(bytes(generated(offExplanation)));
    expect(formatMemoryRecallExplanation(explanation)).toBe(formatMemoryRecallExplanation(offExplanation));
    const prompt = buildAnswerPrompt(question, ids(rows), corpus, answerOptions);
    expect(prompt.prompt).toBe(offPrompt.prompt);
    expect(prompt.contextIds).toEqual(offPrompt.contextIds);
  }
  for (const enumerable of [true, false]) {
    for (const strategy of ["auto", "off"] as const) {
      const value = policy({ value: true, enumerable }, false, strategy);
      const effective = planMemoryRetrieval(text, value, "auto");
      expect(effective.policy).toHaveProperty("predicatePairRecall", true);
      expect(effective.candidates?.variants).toEqual(expectedVariants);
      expect(ids(await store.search(query(value)))).toEqual([pottery.id, choir.id]);
      const explanation = await explain(value);
      expect(explanation.surfaced.map((row) => row.recordId)).toEqual([pottery.id, choir.id]);
      expect(explanation.query.retrieval).toBe(value);
      // Prompt construction takes fixed ranks and answer options, not this retrieval opt-in.
      const prompt = buildAnswerPrompt(question, ids(offRows), corpus, answerOptions);
      expect(prompt.prompt).toBe(offPrompt.prompt);
      expect(prompt.contextIds).toEqual(offPrompt.contextIds);
    }
  }
  const offStrategy = policy(undefined, false, "off");
  const offStrategyRows = await store.search(query(offStrategy));
  for (const value of inactive) {
    Object.defineProperty(value, "strategy", { value: "off", enumerable: true, configurable: true });
    expect(bytes(await store.search(query(value)))).toBe(bytes(offStrategyRows));
  }
  expect(reads).toBe(0);
});

it("PPR-OWNER-ID-GRAMMAR: serves both caller premises for mapped lowercase and opaque IDs, never a namesake", async () => {
  for (const ownerId of ["ada", "user:a9-42"]) {
    const { store } = fixtureStore();
    const turn = (content: string, importance: number, turnId: string, speaker: string, adaId = ownerId) =>
      store.put({ scope: "workspace", workspaceId: "w", content, importance, tags: [], metadata: { source: {
        version: "conversation-raw/v1", conversationId: adaId, sessionId: "s", turnId, turnIndex: Number(turnId),
        role: "user", speaker, coordinateSystem: "stored-record", originalSpan: { start: 0, end: content.length },
        participants: [{ id: adaId, name: "Ada" }, { id: "b", name: "Bora" }]
      } } });
    const choir = await turn("Ada: I joined the choir in 2021. Pottery brochure.", 0.98, "1", ownerId);
    const duplicate = await turn("Ada joined the choir in 2021. Pottery timetable.", 0.97, "2", ownerId);
    // The other roster uses the same display name, not the caller's stable participant ID.
    await turn("Ada did pottery in 2019.", 0.96, "3", "other", "other");
    const pottery = await turn("Ada did pottery in 2020.", 0.94, "4", "b");
    const request = { ...query(policy()), text: "Did I do pottery before or after joining the choir?", ownerId };
    expect(ids(await store.search(request))).toEqual([choir.id, duplicate.id]);
    expect.soft(ids(await store.search({ ...request, retrieval: on() })).sort(), ownerId).toEqual([choir.id, pottery.id].sort());
    const unmapped = { ...request, ownerId: "unknown:42" };
    expect.soft(bytes(await store.search({ ...unmapped, retrieval: on() })), "no roster entry")
      .toBe(bytes(await store.search(unmapped)));
  }
  const { store, put } = fixtureStore(); // Even an exact display-name-shaped ID is not its own roster entry.
  await put("Ada joined the choir in 2021. Pottery brochure.", 0.98);
  await put("Ada joined the choir in 2021. Pottery timetable.", 0.97);
  await put("Ada did pottery in 2020.", 0.94);
  const given = { ...query(policy()), text: "Did I do pottery before or after joining the choir?", ownerId: "Ada" };
  expect.soft(bytes(await store.search({ ...given, retrieval: on() })), "no participant mapping")
    .toBe(bytes(await store.search(given)));
  const lower = "How long between ada starting pottery and joining choir?";
  expect(planMemoryQueryVariants(lower, on())).toEqual(planMemoryQueryVariants(lower, policy()));
});

it("PPR-LEAVE-INFLECTION: serves left school and joined choir at k=2 for leave and leaving", async () => {
  const { store, put } = fixtureStore(true);
  const choir = await put("Ada joined the choir in 2021. School brochure.", 0.98);
  const duplicate = await put("Ada joined the choir in 2021. School timetable.", 0.97);
  const left = await put("Ada left school in 2020.", 0.94);
  for (const question of ["Did I leave school before or after joining the choir?", "How long between Ada leaving school and joining the choir?"]) {
    const request = { ...query(policy()), text: question, ownerId: "Ada" };
    expect(ids(await store.search(request)), question).toEqual([choir.id, duplicate.id]);
    expect.soft(ids(await store.search({ ...request, retrieval: on() })).sort(), question).toEqual([choir.id, left.id].sort());
  }
});

// Own DATA, but not enumerable: the variant planner reads it, a strategy's layered copy does not.
function quietVariants(pair: boolean, strategy: "auto" | "off"): PairPolicy {
  const out = policy(pair ? { value: true, enumerable: true } : undefined, false, strategy);
  return Object.defineProperty(out, "boundedQueryVariants", { value: "fast", enumerable: false, configurable: true });
}

it("PPR-BOUND-PLAN-INPUTS: a caller-bound re-plan reads the initial plan's inputs and keeps that plan without a pair", async () => {
  const { store, put } = fixtureStore(true);
  const choir = await put("Ada joined the choir in 2021. Pottery brochure.", 0.98);
  const repeated = await put("Ada: I joined the choir in 2021. Pottery timetable.", 0.97);
  await put("Ada did pottery in 2019.", 0.6);
  const did = await put("Ada did pottery in 2020.", 0.94);
  const bora = await put("Bora joined the choir in 2022.", 0.9);
  // Only "Did I ..." text with own-data ON carries a caller; this one names two subjects and no operand pair.
  const twoSubjects = "Did I see when Ada and Bora joined the choir?";
  for (const strategy of ["auto", "off"] as const) {
    // (a) A non-pair question keeps exactly the bounded variants it gets without an ownerId.
    const unbound = { ...query(quietVariants(true, strategy)), text: twoSubjects };
    const expected = bytes(await store.search(unbound));
    // The bounded variants are what put Bora's premise on the page at k=2.
    expect(ids(await store.search(unbound))).toContain(bora.id);
    const plain = quietVariants(true, strategy);
    delete (plain as { boundedQueryVariants?: unknown }).boundedQueryVariants;
    expect(ids(await store.search({ ...unbound, retrieval: plain }))).not.toContain(bora.id);
    expect.soft(bytes(await store.search({ ...unbound, ownerId: "Ada" })), `${strategy} non-pair`).toBe(expected);
    // (b) A first-person comparison binds through the admitted roster and serves the pair.
    const firstPerson = { ...query(quietVariants(true, strategy)), text: "Did I do pottery before or after joining the choir?", ownerId: "Ada" };
    expect.soft(ids(await store.search(firstPerson)).sort(), `${strategy} pair`).toEqual([choir.id, did.id].sort());
    // (c) OFF: an ownerId changes nothing for either question.
    for (const text of [twoSubjects, firstPerson.text]) {
      const off = { ...query(quietVariants(false, strategy)), text };
      expect.soft(bytes(await store.search({ ...off, ownerId: "Ada" })), `${strategy} OFF ${text}`).toBe(bytes(await store.search(off)));
    }
  }
  expect(ids(await store.search({ ...query(policy()), text: "Did I do pottery before or after joining the choir?", ownerId: "Ada" })))
    .toEqual([choir.id, repeated.id]);
});

it("PPR-ROSTER-SCALE-DECLINE: more admitted records than the roster cap still bind the caller from the highest-scoring rows", () => {
  const stamp = (id: string, content: string, importance: number, turnIndex: number): MemoryRecord => ({
    id, scope: "workspace", workspaceId: "w", content, tags: [], importance, createdAt: now, updatedAt: now,
    metadata: speakerMetadata(content, turnIndex)
  });
  const filler = Array.from({ length: 4100 }, (_, i) => stamp(`f${i}`, `Note ${i} about the weather.`, 0.02, 100 + i));
  const choir = stamp("choir", "Ada joined the choir in 2021. Pottery brochure.", 0.98, 1);
  const repeated = stamp("repeated", "Ada: I joined the choir in 2021. Pottery timetable.", 0.97, 2);
  const did = stamp("did", "Ada did pottery in 2020.", 0.94, 3);
  const records = [...filler, choir, repeated, did];
  const request = { ...query(on()), text: "Did I do pottery before or after joining the choir?", ownerId: "Ada" };
  expect(ids(searchMemoryRecords(records, { ...request, retrieval: policy() }))).toEqual(["choir", "repeated"]);
  expect(ids(searchMemoryRecords(records, request)).sort()).toEqual(["choir", "did"]);
});

it("PPR-ROSTER-SCALE-DECLINE: conflicting caller display names still decline, and the explanation says so", async () => {
  const { store } = fixtureStore();
  const turn = (content: string, importance: number, conversationId: string, name: string) => store.put({ scope: "workspace", workspaceId: "w",
    content, importance, tags: [], metadata: { source: { version: "conversation-raw/v1", conversationId, sessionId: "s", turnId: "1", turnIndex: 1,
      role: "user", speaker: "ada", participants: [{ id: "ada", name }], start: 0, end: content.length } } });
  const choir = await turn("Ada joined the choir in 2021. Pottery brochure.", 0.98, "c1", "Ada");
  const repeated = await turn("Ada joined the choir in 2021. Pottery timetable.", 0.97, "c2", "Ada L.");
  await turn("Ada did pottery in 2020.", 0.94, "c3", "Ada");
  const request = { ...query(on()), text: "Did I do pottery before or after joining the choir?", ownerId: "ada" };
  const page = await store.search(request);
  expect(ids(page)).toEqual([choir.id, repeated.id]);
  for (const row of page) expect(row.strategy?.why).toMatch(/caller pair recall declined: admitted rosters name the caller differently/u);
  const legacy = await store.search({ ...request, retrieval: policy() });
  for (const row of legacy) expect(row.strategy?.why).not.toMatch(/declined/u);
  expect(ids(legacy)).toEqual(ids(page));
});
