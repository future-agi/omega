import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildConversationFactValidity, conversationFactValidityJson } from "../extract/conversation-facts.js";
import { explainMemoryRecall } from "../memory-explain.js";
import { createBitemporalEnvelope, withBitemporalEnvelope } from "../temporal/envelope.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";
import { buildContextPack, FileMemoryStore, InMemoryMemoryStore, renderContextPack, searchMemoryRecords, summarizeContextPack } from "./memory.js";

// Deterministic fixtures only: no provider, embedder, selector or live benchmark.
const clock = vi.hoisted(() => ({ ids: 0, now: "2026-11-01T12:00:00.000Z" }));
vi.mock("../internal/id.js", () => ({
  createId: (prefix: string) => `${prefix}_supersession_${++clock.ids}`,
  nowIso: () => clock.now
}));
const OLD = "2021-01-01T00:00:00.000Z", NEW = "2024-01-01T00:00:00.000Z";
// Intersection keeps RED type-compatible before the public option is implemented.
type Policy = MemoryRetrievalPolicy & { readonly supersessionOrder?: boolean };
const policy: Policy = { mode: "keyword", strategy: "off", includeDiagnostics: true, rankFusion: false,
  replyPromotion: false, joinCompletion: false, lexicalAssociation: false, answerTimeSelection: false };
const query = (retrieval: Policy = policy): MemoryQuery => ({
  text: "Paris Berlin Rome Oslo", scopes: ["user"], ownerId: "owner", agentId: "agent", now: clock.now, limit: 20, retrieval
});

function fact(id: string, subject: string, object: string, validFrom: string, importance = 0.5): MemoryRecord {
  const subjectId = JSON.stringify(["conversation", "participant", subject]);
  const source: JsonObject = { conversationId: "conversation", timestamp: validFrom };
  const data: JsonObject = { version: "conversation-fact/v1", subjectId, subject, relation: "state:residence.city", object,
    event: false, negated: false, assertionStatus: "asserted", participants: [{ id: subject, name: subject }] };
  const validity = buildConversationFactValidity("semantic", data, source)!;
  return { id, scope: "user", ownerId: "owner", agentId: "agent", kind: "semantic",
    content: subject === "I" ? (object === "Paris" ? "I live in Paris." : `I moved to ${object}.`) : `${subject} lives in ${object}.`,
    tags: [], importance, createdAt: clock.now, updatedAt: clock.now,
    metadata: withBitemporalEnvelope({ source, fact: { ...data, validity: conversationFactValidityJson(validity) } },
      createBitemporalEnvelope({ validFrom, recordedAt: clock.now, coverage: "asserted" })) };
}
// Held-out-style case 1: the older value matches more query tokens at a higher importance.
const scoreGap = () => [{ ...fact("old", "I", "Paris", OLD, 0.9), content: "I live in Paris, near Rome and Oslo." },
  fact("new", "I", "Berlin", NEW, 0.5)];
// Held-out-style case 2: two subjects interleaved, no envelopes anywhere.
const interleaved = () => {
  const records = [fact("alice-old", "Alice", "Paris", OLD, 0.9), fact("bob-new", "Bob", "Oslo", NEW),
    fact("alice-new", "Alice", "Berlin", NEW), fact("bob-old", "Bob", "Rome", OLD, 0.9)];
  for (const record of records) delete record.metadata!.omegaTemporal;
  return records;
};
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
const options = { embedder: null, selector: null, graph: false, lexical: null, writeGate: false } as const;
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

/** Permutation only: every surfaced row is the OFF row with the same id. */
function expectPermutation(enabled: readonly MemorySearchResult[], baseline: readonly MemorySearchResult[]): void {
  expect([...ids(enabled)].sort()).toEqual([...ids(baseline)].sort());
  for (const row of enabled) expect(row).toEqual(baseline.find((r) => r.record.id === row.record.id));
}

for (const mode of ["keyword", "hybrid"] as const) describe(`${mode}: supersessionOrder`, () => {
  const off: Policy = { ...policy, mode };
  const on: Policy = { ...off, supersessionOrder: true };

  it("ON_SCORE_GAP_NEWER_WINS", async () => {
    const records = scoreGap(), bytes = JSON.stringify(records);
    const baseline = searchMemoryRecords(records, query(off));
    expect(ids(baseline)).toEqual(["old", "new"]);
    // Precondition: the fixed 0.5 demotion alone cannot overturn this score gap.
    expect(ids(searchMemoryRecords(records, query({ ...off, supersessionDemotion: true })))[0]).toBe("old");
    const enabled = searchMemoryRecords(records, query(on));
    expect(ids(enabled)).toEqual(["new", "old"]);
    expectPermutation(enabled, baseline);
    expect(ids(searchMemoryRecords(records, { ...query(on), limit: 1 }))).toEqual(["new"]);
    expect(JSON.stringify(records)).toBe(bytes);
    // The order reaches store output.
    const store = new InMemoryMemoryStore(options);
    const stored = await Promise.all(records.map((record) => store.put(record)));
    const contentOf = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.content);
    expect(contentOf(await store.search(query(off)))).toEqual(stored.map((record) => record.content));
    expect(contentOf(await store.search(query(on)))).toEqual([stored[1]!.content, stored[0]!.content]);
  });

  it("ON_NO_ENVELOPE_INTERLEAVED_NEWER_WINS", () => {
    const records = interleaved();
    const baseline = searchMemoryRecords(records, query(off));
    const offIds = ids(baseline);
    expect(offIds.indexOf("alice-old")).toBeLessThan(offIds.indexOf("alice-new"));
    expect(offIds.indexOf("bob-old")).toBeLessThan(offIds.indexOf("bob-new"));
    // Precondition: demotion abstains without envelopes.
    expect(searchMemoryRecords(records, query({ ...off, supersessionDemotion: true }))).toEqual(baseline);
    const enabled = searchMemoryRecords(records, query(on));
    const onIds = ids(enabled);
    expect(onIds.indexOf("alice-new")).toBeLessThan(onIds.indexOf("alice-old"));
    expect(onIds.indexOf("bob-new")).toBeLessThan(onIds.indexOf("bob-old"));
    for (const subject of ["alice", "bob"]) {
      const positions = (list: string[]) => list.flatMap((id, i) => id.startsWith(`${subject}-`) ? [i] : []);
      expect(positions(onIds)).toEqual(positions(offIds));
    }
    expectPermutation(enabled, baseline);
  });

  it("CONTROL_UNRELATED_SUBJECTS_UNCHANGED", () => {
    const records = [fact("alice-old", "Alice", "Paris", OLD, 0.9), fact("bob-new", "Bob", "Oslo", NEW)];
    expect(searchMemoryRecords(records, query(on))).toEqual(searchMemoryRecords(records, query(off)));
  });

  it("CONTROL_EQUAL_INSTANT_UNCHANGED", () => {
    const records = [fact("old", "I", "Paris", OLD), fact("new", "I", "Berlin", "2021-01-01T01:00:00+01:00")];
    expect(searchMemoryRecords(records, query(on))).toEqual(searchMemoryRecords(records, query(off)));
    // A tie anywhere in the family abstains for the whole family: the newest member, last under OFF, stays last.
    const tied = [fact("old", "I", "Paris", OLD, 0.9), fact("same", "I", "Rome", "2021-01-01T01:00:00+01:00", 0.9),
      fact("newest", "I", "Berlin", NEW, 0.5)];
    const baseline = searchMemoryRecords(tied, query(off));
    expect(ids(baseline).at(-1)).toBe("newest");
    expect(searchMemoryRecords(tied, query(on))).toEqual(baseline);
  });

  it("CONTROL_INHERITED_OR_ACCESSOR_EXACT_MODE_UNCHANGED", async () => {
    const records = scoreGap(), text = "I";
    const { mode: _mode, ...rest } = off;
    const inherited = (extra: Policy): Policy => Object.assign(Object.create({ mode: "exact" }) as Policy, rest, extra);
    const accessor = (extra: Policy): Policy => Object.defineProperty({ ...rest, ...extra }, "mode", { get: () => "exact", enumerable: true });
    const store = new InMemoryMemoryStore(options);
    for (const record of records) await store.put(record);
    for (const [name, build] of [["inherited", inherited], ["accessor", accessor]] as const) {
      const baseline = searchMemoryRecords(records, { ...query(build({})), text });
      expect(baseline).toHaveLength(2);
      expect(searchMemoryRecords(records, { ...query(build({ supersessionOrder: true })), text })).toEqual(baseline);
      // The explanation runs the same recall as search: it abstains on the same inherited or accessor exact mode.
      const searched = (await store.search({ ...query(build({ supersessionOrder: true })), text })).map((row) => row.record.id);
      const explained = await explainMemoryRecall(store, { ...query(build({ supersessionOrder: true })), text }, { now: () => clock.now });
      expect(explained.surfaced.map((row) => row.recordId), `explain/${name}`).toEqual(searched);
      const explainedOff = await explainMemoryRecall(store, { ...query(build({})), text }, { now: () => clock.now });
      expect(explained.surfaced.map((row) => row.recordId), `explain-off/${name}`).toEqual(explainedOff.surfaced.map((row) => row.recordId));
    }
  });

  it("CONTROL_HISTORY_CUE_UNCHANGED", () => {
    const records = scoreGap();
    const text = "Where did I used to live Paris Berlin Rome Oslo";
    expect(searchMemoryRecords(records, { ...query(on), text })).toEqual(searchMemoryRecords(records, { ...query(off), text }));
  });

  it("CONTROL_ASOF_UNCHANGED", () => {
    const records = scoreGap();
    const asOf = { validTime: clock.now };
    const baseline = searchMemoryRecords(records, { ...query(off), asOf });
    expect(baseline).toHaveLength(2);
    expect(searchMemoryRecords(records, { ...query(on), asOf })).toEqual(baseline);
  });
});

for (const backend of ["memory", "file"] as const) it(`${backend}: OFF_BYTE_IDENTICAL`, async () => {
  const file = backend === "file" ? await (async () => {
    const root = path.resolve(import.meta.dirname, "../../../../.omega/supersession-order/tests");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "store-")); directories.push(directory);
    return path.join(directory, "memory.json");
  })() : undefined;
  const store = file === undefined ? new InMemoryMemoryStore(options) : new FileMemoryStore(file, options);
  for (const record of scoreGap()) await store.put(record);
  const stored = JSON.stringify(await store.list()), operations = JSON.stringify(await store.listOperations());
  const fileBytes = file === undefined ? undefined : await readFile(file, "utf8");
  async function capture(retrieval: Policy) {
    const rows = await store.search(query(retrieval));
    const pack = buildContextPack(rows, { query: query().text });
    // This is the receipt payload consumed by the agent's recall trace, not a new synthetic event.
    const receipt = summarizeContextPack(pack);
    const explanation = await explainMemoryRecall(store, query(retrieval), { now: () => clock.now });
    return JSON.stringify({ rows, pack, prompt: renderContextPack(pack), receipt, surfaced: explanation.surfaced });
  }
  for (const strategy of ["off", "auto"] as const) {
    const baseline = await capture({ ...policy, strategy });
    for (const mode of ["omitted", "false", "inherited", "accessor", "inherited-accessor", "truthy"]) {
      const retrieval: Policy = { ...policy, strategy };
      const getter = vi.fn(() => { throw new Error("supersessionOrder accessor must not run"); });
      if (mode === "false") Object.defineProperty(retrieval, "supersessionOrder", { value: false, enumerable: true });
      if (mode === "inherited") Object.setPrototypeOf(retrieval, { supersessionOrder: true });
      if (mode === "accessor") Object.defineProperty(retrieval, "supersessionOrder", { get: getter, enumerable: true });
      if (mode === "inherited-accessor") Object.setPrototypeOf(retrieval, Object.defineProperty({}, "supersessionOrder", { get: getter }));
      if (mode === "truthy") Object.defineProperty(retrieval, "supersessionOrder", { value: "true", enumerable: true });
      expect(await capture(retrieval), `${strategy}/${mode}`).toBe(baseline);
      expect(getter, `${strategy}/${mode}`).not.toHaveBeenCalled();
      expect(JSON.stringify(await store.list())).toBe(stored);
      expect(JSON.stringify(await store.listOperations())).toBe(operations);
      if (file !== undefined) expect(await readFile(file, "utf8")).toBe(fileBytes);
    }
  }
});

it("OFF_NO_PROTO_POLLUTION", () => {
  const records = scoreGap();
  const baseline = ids(searchMemoryRecords(records, query()));
  expect(baseline).toEqual(["old", "new"]);
  // Build every option BEFORE polluting the prototype: a descriptor literal would itself inherit `value`.
  const accessor: Policy = { ...policy };
  Object.defineProperty(accessor, "supersessionOrder", { get: () => false, enumerable: true });
  const prepared: Policy[] = [{ ...policy }, accessor];
  const proto = Object.prototype as Record<string, unknown>;
  const saved = ["value", "supersessionOrder"].map((key) => ({ key, had: Object.hasOwn(proto, key), previous: proto[key] }));
  let observed: string[][] = [];
  proto.value = true;
  proto.supersessionOrder = true;
  try {
    observed = prepared.map((retrieval) => ids(searchMemoryRecords(records, query(retrieval))));
  } finally {
    for (const { key, had, previous } of saved) if (had) proto[key] = previous; else delete proto[key];
  }
  for (const order of observed) expect(order).toEqual(baseline);
});
