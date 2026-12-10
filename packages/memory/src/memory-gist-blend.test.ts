import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { MemoryGistBlendEvidence, MemoryGistBlendPolicy } from "./memory-gist-blend.js";

const rows: readonly { readonly score: number; readonly record: { readonly id: string; readonly orgId: string; readonly content: string } }[] = Object.freeze([4, 3, 2, 1].map((score, id) => Object.freeze({ score,
  record: Object.freeze({ id: String(id), orgId: "local", content: `Speaker: I did not visit place ${id}.` }) })));
type Row = (typeof rows)[number];
const head = rows[0]!, second = rows[1]!, third = rows[2]!, tail = rows[3]!;
const evidence = (source: Row, values = [1, 0]): MemoryGistBlendEvidence<Row> =>
  ({ source, sourceContent: source.record.content, embedding: { kind: "document", values } });
const on: MemoryGistBlendPolicy = { enabled: true, weight: 3, query: { kind: "query", values: [1, 0] } };
const tailEvidence = (row: Row) => row === tail ? evidence(row) : undefined;
// RED for EVERY case: the base lacks memory-gist-blend.js. Import inside each case, not at collection.
const blend = async (input = rows, lookup = tailEvidence, policy: MemoryGistBlendPolicy = {}) =>
  (await import("./memory-gist-blend.js")).blendMemoryGistRanking(input, lookup, policy);

// Shared negative gate: full-list membership can pass even when invalid vectors change ranking.
const rejectVector = async (values: number[]) => {
  for (const result of [
    await blend(rows, (row) => row === tail ? evidence(row, values) : undefined, on),
    await blend(rows, tailEvidence, { ...on, query: { kind: "query", values } })
  ]) {
    expect(result).toHaveLength(rows.length); expect(new Set(result)).toEqual(new Set(rows));
    expect(result).toBe(rows);
  }
  expect(await blend(rows, tailEvidence, on)).toEqual([head, tail, second, third]);
};

describe("blendMemoryGistRanking", () => {
  it("is reference-neutral when absent, disabled or zero-weight without reading evidence", async () => {
    const lookup = vi.fn(tailEvidence);
    for (const policy of [{}, { ...on, enabled: false }, { ...on, weight: 0 }]) expect(await blend(rows, lookup, policy)).toBe(rows);
    expect(lookup).not.toHaveBeenCalled();
  });
  it("exercises score blending while retaining original records, scores and the full multiset", async () => {
    const lookup = vi.fn(tailEvidence), result = await blend(rows, lookup, on);
    expect(result).toEqual([head, tail, second, third]); expect(result[1]).toBe(tail);
    expect(new Set(result)).toEqual(new Set(rows)); expect(result.map((row) => row.score)).toEqual([4, 1, 3, 2]);
    expect(lookup.mock.calls.map(([row]) => row)).toEqual([second, third, tail]);
  });
  it("does not spend a fixed rescue slot when the gist cannot overcome the score gap", async () => {
    expect(await blend(rows, tailEvidence, { ...on, weight: 0.5 })).toEqual(rows);
  });
  it("rejects mismatched source identity and stale source text independently of full-list recall", async () => {
    for (const bad of [{ ...evidence(tail), source: { ...tail } }, { ...evidence(tail), sourceContent: "old text" }]) {
      const result = await blend(rows, (row) => row === tail ? bad : undefined, on);
      expect(new Set(result)).toEqual(new Set(rows)); expect(result).toBe(rows);
    }
  });
  it("keeps false gist claims and metadata out of answer records and scoring", async () => {
    const badText = Object.defineProperties(evidence(tail), {
      text: { get: () => { throw new Error("invented gist must not become an answer"); } },
      metadata: { get: () => { throw new Error("bookkeeping must not score"); } }
    });
    const result = await blend(rows, (row) => row === tail ? badText : undefined, on);
    expect(result[1]).toBe(tail); expect(result[1]?.record.content).toBe("Speaker: I did not visit place 3.");
  });
  it("ignores foreign-tenant evidence with colliding ids while the local canary still moves", async () => {
    const foreign = { ...tail, record: { ...tail.record, orgId: "foreign" } };
    expect(await blend(rows, (row) => row === tail ? evidence(foreign) : undefined, on)).toBe(rows);
    expect((await blend(rows, tailEvidence, on))[1]).toBe(tail);
  });
  it("preserves the protected top window even when aggregate recall and tail activation pass", async () => {
    const result = await blend(rows, tailEvidence, { ...on, protectedHead: 2 });
    expect(new Set(result)).toEqual(new Set(rows)); expect(result.slice(0, 2)).toEqual([head, second]);
    expect(result).toEqual([head, second, tail, third]);
  });
  it("requires query and document task kinds and finite dense nonzero equal-length vectors", async () => {
    expect(await blend(rows, tailEvidence, { ...on, query: { kind: "document", values: [1, 0] } })).toBe(rows);
    for (const values of [[], [0, 0], [1], [NaN, 1], [Infinity, 0], new Array<number>(2)]) {
      expect(await blend(rows, (row) => row === tail ? evidence(row, values) : undefined, on)).toBe(rows);
      expect(await blend(rows, tailEvidence, { ...on, query: { kind: "query", values } })).toBe(rows);
    }
    expect(await blend(rows, (row) => row === tail ? { ...evidence(row), embedding: { kind: "query", values: [1, 0] } } : undefined, on)).toBe(rows);
  });
  it("preserves exact score ties and ignores negative cosine rather than taxing the head", async () => {
    expect(await blend(rows, tailEvidence, { ...on, weight: 2 })).toEqual([head, second, tail, third]);
    expect(await blend(rows, (row) => row === tail ? evidence(row, [-1, 0]) : undefined, on)).toBe(rows);
  });
  it("leaves missing evidence and invalid budgets neutral without calling the scorer", async () => {
    const lookup = vi.fn(tailEvidence);
    for (const weight of [-1, NaN, Infinity]) expect(await blend(rows, lookup, { ...on, weight })).toBe(rows);
    for (const protectedHead of [0, -1, 1.5, Infinity, 4]) expect(await blend(rows, lookup, { ...on, protectedHead })).toBe(rows);
    expect(lookup).not.toHaveBeenCalled(); expect(await blend(rows, () => undefined, on)).toBe(rows);
  });
  it("uses descriptor-backed caller fields rather than proxy get traps", async () => {
    const trap = { get: () => { throw new Error("plain caller field read"); } };
    const result = await blend(rows, (row) => row === tail ? new Proxy(evidence(row), trap) : undefined, new Proxy(on, trap));
    expect(result).toEqual([head, tail, second, third]);
  });
  it("refuses nonfinite base scores rather than creating an unstable ranking", async () => {
    const input = Object.freeze([head, { ...second, score: NaN }, third, tail]);
    expect(await blend(input, tailEvidence, on)).toBe(input);
  });

  // RED2 against the r1 helper: Array.from fills holes from prototypes/iterators or runs caller reads.
  it("RED2 L6-W4-01 rejects inherited sparse elements in query and document vectors", async () => {
    const prototype = Object.assign(Object.create(Array.prototype), { 0: 1, 1: 0 });
    const values = Object.setPrototypeOf(new Array<number>(2), prototype);
    expect(Object.hasOwn(values, "0")).toBe(false); expect(Object.hasOwn(values, "1")).toBe(false);
    await rejectVector(values);
  });
  it("RED2 L6-W4-01 rejects iterator-filled holes and ignores iterators on valid dense vectors", async () => {
    const iterator = vi.fn(function* () { yield 1; yield 0; });
    const values = Object.defineProperty(new Array<number>(2), Symbol.iterator, { value: iterator });
    await rejectVector(values); expect(iterator).not.toHaveBeenCalled();
    const iteratorRead = vi.fn(() => { throw new Error("caller iterator must not be read"); });
    const dense = Object.defineProperty([1, 0], Symbol.iterator, { get: iteratorRead });
    const result = await blend(rows, (row) => row === tail ? evidence(row, dense) : undefined,
      { ...on, query: { kind: "query", values: dense } });
    expect(result).toEqual([head, tail, second, third]); expect(iteratorRead).not.toHaveBeenCalled();
    expect(result).toHaveLength(rows.length); expect(new Set(result)).toEqual(new Set(rows));
  });
  it("RED2 L6-W4-01 snapshots proxy vector elements without ordinary get traps", async () => {
    const get = vi.fn(() => { throw new Error("ordinary vector read"); });
    const values = new Proxy([1, 0], { get });
    const result = await blend(rows, (row) => row === tail ? evidence(row, values) : undefined,
      { ...on, query: { kind: "query", values } });
    expect(result).toEqual([head, tail, second, third]); expect(get).not.toHaveBeenCalled();
    expect(result).toHaveLength(rows.length); expect(new Set(result)).toEqual(new Set(rows));
  });
  it("RED2 L6-W4-01 rejects accessor vector elements without invoking getters", async () => {
    const get = vi.fn(() => 1), values = Object.defineProperty([1, 0], "0", { get });
    await rejectVector(values); expect(get).not.toHaveBeenCalled();
  });
  // Artifact RED2: append this case/imports to the raw r1 test, retaining its unannotated fixture.
  // Copying this entire FIX2 test already includes the packaging fix, so this is not a helper RED.
  it("RED2 L6-W4-02 ships the widened fixture type in the canonical standalone test", async () => {
    const source = readFileSync(new URL("./memory-gist-blend.test.ts", import.meta.url), "utf8");
    expect(source).toMatch(/^const rows: readonly \{/m);
    expectTypeOf<Row["record"]["orgId"]>().toEqualTypeOf<string>();
    const foreign: Row = { ...tail, record: { ...tail.record, orgId: "foreign" } };
    expect(await blend(rows, (row) => row === tail ? evidence(foreign) : undefined, on)).toBe(rows);
    expect((await blend(rows, tailEvidence, on))[1]).toBe(tail);
  });
  // Handoff RED2: the r1 helper lacks the isolated-arm contract, not a runtime coverage guard.
  it("RED2 L6-W4-03 documents coverage-off isolation with an exercised ordering canary", async () => {
    const result = await blend(rows, tailEvidence, on);
    expect(result).toEqual([head, tail, second, third]); expect(result[1]).toBe(tail);
    expect(result.map((row) => row.score)).toEqual([4, 1, 3, 2]);
    expect(result).toHaveLength(rows.length); expect(new Set(result)).toEqual(new Set(rows));
    const { coverageRerank } = await import("./strategy/coverage.js");
    const covered = coverageRerank(result.map((row) => ({ id: row.record.id, score: row.score,
      text: "shared", row })), "shared", { weight: 0.35, poolSize: rows.length }).map((entry) => entry.row);
    // Negative control: downstream coverage discards the gist order despite preserving membership.
    expect(new Set(covered)).toEqual(new Set(rows)); expect(covered).toEqual(rows);
    expect(covered[1]).not.toBe(tail);
    const source = readFileSync(new URL("./memory-gist-blend.ts", import.meta.url), "utf8");
    expect(source).toContain("Integration: coverage disabled; all downstream placement stages disabled.");
    expect(source).toContain("Require an exercised integration canary for every admitted coverage/placement configuration.");
  });
});
