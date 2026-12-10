import { describe, expect, it } from "vitest";

import type { DatasetRow } from "./dataset-parsing.js";
import { runCheck } from "./reconciliation-checks.js";
import type { ReconciliationCheckSpec, ReconciliationRefusal } from "./reconciliation.js";

const ledger: DatasetRow[] = [
  { id: 1, region: "eu", amount: 10, note: "a" },
  { id: 2, region: "us", amount: "20.5", note: "" },
  { id: 3, region: "eu", amount: 30, note: null }
];
const warehouse: DatasetRow[] = [
  { id: 1, region: "eu", amount: 10 },
  { id: 2, region: "us", amount: 20.5 },
  { id: 3, region: "eu", amount: 30 }
];
const loaded = new Map<string, readonly DatasetRow[]>([["ledger", ledger], ["warehouse", warehouse], ["empty", []]]);

function run(check: ReconciliationCheckSpec, data = loaded) {
  const refusals: ReconciliationRefusal[] = [];
  const result = runCheck(check, data, refusals);
  return { result, refusals };
}
const inv = (invariant: never, dataset = "ledger"): ReconciliationCheckSpec => ({ id: "c", kind: "invariant", dataset, invariant });

describe("row_count checks", () => {
  it("compares against another dataset and reports the signed delta", () => {
    const ok = run({ id: "c", kind: "row_count", dataset: "ledger", equalsDataset: "warehouse" });
    expect(ok.result).toMatchObject({ kind: "row_count", expected: 3, observed: 3, delta: 0, passed: true });
    const loadedShort = new Map(loaded).set("warehouse", warehouse.slice(0, 1));
    const bad = run({ id: "c", kind: "row_count", dataset: "ledger", equalsDataset: "warehouse" }, loadedShort);
    expect(bad.result).toMatchObject({ expected: 1, observed: 3, delta: 2, passed: false });
    expect(bad.result!.description).toBe("rows(ledger) == rows(warehouse)");
  });

  it("compares against a literal, including zero, and honours a custom description", () => {
    expect(run({ id: "c", kind: "row_count", dataset: "empty", expected: 0 }).result).toMatchObject({ passed: true, observed: 0 });
    expect(run({ id: "c", kind: "row_count", dataset: "ledger", expected: 5, description: "custom" }).result).toMatchObject({ passed: false, delta: -2, description: "custom" });
  });

  it("refuses when it has nothing to compare against, or compares against an unknown dataset", () => {
    const none = run({ id: "c", kind: "row_count", dataset: "ledger" });
    expect(none.result).toBeUndefined();
    expect(none.refusals).toEqual([expect.objectContaining({ code: "invalid_column", checkId: "c" })]);
    const unknown = run({ id: "c", kind: "row_count", dataset: "ledger", equalsDataset: "ghost" });
    expect(unknown.refusals).toEqual([expect.objectContaining({ code: "unknown_dataset", datasetName: "ghost" })]);
  });
});

describe("unknown or unloadable datasets", () => {
  it("an unknown name is a refusal; a name that failed to load (present but undefined) adds no second refusal", () => {
    expect(run({ id: "c", kind: "row_count", dataset: "ghost", expected: 1 }).refusals).toEqual([expect.objectContaining({ code: "unknown_dataset", datasetName: "ghost" })]);
    const failed = new Map<string, readonly DatasetRow[]>([["broken", undefined as never]]);
    const { result, refusals } = run({ id: "c", kind: "row_count", dataset: "broken", expected: 1 }, failed);
    expect(result).toBeUndefined();
    expect(refusals).toEqual([]);
  });
});

describe("aggregate_equality checks", () => {
  const agg = (over: Record<string, unknown>): ReconciliationCheckSpec => ({ id: "c", kind: "aggregate_equality", dataset: "ledger", column: "amount", op: "sum", ...over }) as never;

  it("sums numeric strings and numbers, comparing exactly when no tolerance is given", () => {
    expect(run(agg({ expected: 60.5 })).result).toMatchObject({ observed: 60.5, expected: 60.5, delta: 0, passed: true });
    const off = run(agg({ expected: 60.4 })).result!;
    expect(off.passed).toBe(false);
    expect(off.delta).toBeCloseTo(0.1, 10);
    expect(off).not.toHaveProperty("tolerance");
  });

  it("an explicit tolerance admits a small delta, both signs, and is carried on the result", () => {
    expect(run(agg({ expected: 60.4, tolerance: 0.2 })).result).toMatchObject({ passed: true, tolerance: 0.2 });
    expect(run(agg({ expected: 60.7, tolerance: 0.2 })).result).toMatchObject({ passed: false });
    expect(run(agg({ expected: 60.7, tolerance: 0.2 })).result!.delta).toBeLessThan(0);
  });

  it("min, max, mean and count compute what they say; count skips null and blank cells", () => {
    expect(run(agg({ op: "min", expected: 10 })).result!.passed).toBe(true);
    expect(run(agg({ op: "max", expected: 30 })).result!.passed).toBe(true);
    expect(run(agg({ op: "mean", expected: 20.166666666666668 })).result!.passed).toBe(true);
    expect(run(agg({ column: "note", op: "count", expected: 1 })).result).toMatchObject({ observed: 1, passed: true });
    expect(run(agg({ column: "id", op: "count", expected: 3 })).result!.passed).toBe(true);
  });

  it("reconciles against another dataset's aggregate, with a different column or op when given", () => {
    expect(run(agg({ equals: { dataset: "warehouse" } })).result).toMatchObject({ expected: 60.5, passed: true });
    expect(run(agg({ op: "max", equals: { dataset: "warehouse", op: "sum", column: "id" }, expected: undefined })).result).toMatchObject({ expected: 6, observed: 30, passed: false });
    expect(run(agg({ equals: { dataset: "warehouse" } })).result!.description).toBe("sum(ledger.amount) == sum(warehouse.amount)");
  });

  it("an empty dataset sums to 0 but has no min, max or mean (a refusal, not a pass)", () => {
    expect(run(agg({ dataset: "empty", expected: 0 })).result).toMatchObject({ observed: 0, passed: true });
    for (const op of ["min", "max", "mean"]) {
      const { result, refusals } = run(agg({ dataset: "empty", op, expected: 0 }));
      expect(result).toBeUndefined();
      expect(refusals[0]).toMatchObject({ code: "invalid_column" });
    }
    expect(run(agg({ dataset: "empty", op: "count", column: "amount", expected: 0 })).result!.passed).toBe(true);
  });

  it("refuses an absent or non-numeric column instead of reconciling around it", () => {
    for (const column of ["missing", "region", "note"]) {
      const { result, refusals } = run(agg({ column, expected: 0 }));
      expect(result).toBeUndefined();
      expect(refusals[0]).toMatchObject({ code: "invalid_column", datasetName: "ledger" });
    }
    expect(run(agg({ column: "missing", op: "count", expected: 0 })).refusals[0]).toMatchObject({ code: "invalid_column" });
    const nonFinite = new Map(loaded).set("ledger", [{ amount: Number.POSITIVE_INFINITY }]);
    expect(run(agg({ expected: 0 }), nonFinite).refusals[0]).toMatchObject({ code: "invalid_column" });
  });

  it("refuses a missing expectation, an unknown comparison dataset, and a comparison column that is absent there", () => {
    expect(run(agg({})).refusals[0]).toMatchObject({ code: "invalid_column", checkId: "c" });
    expect(run(agg({ equals: { dataset: "ghost" } })).refusals[0]).toMatchObject({ code: "unknown_dataset", datasetName: "ghost" });
    expect(run(agg({ equals: { dataset: "warehouse", column: "nope" } })).refusals[0]).toMatchObject({ code: "invalid_column", datasetName: "warehouse" });
  });
});

describe("invariant checks", () => {
  it("row_count_positive fails an empty dataset with exactly one violation", () => {
    expect(run(inv({ type: "row_count_positive" } as never, "ledger")).result).toMatchObject({ passed: true, observed: 0 });
    expect(run(inv({ type: "row_count_positive" } as never, "empty")).result).toMatchObject({ passed: false, observed: 1, expected: 0, delta: 1 });
  });

  it("non_null counts null, missing and blank-string cells as violations", () => {
    const result = run(inv({ type: "non_null", column: "note" } as never)).result!;
    expect(result).toMatchObject({ kind: "invariant", observed: 2, passed: false, description: "non_null(ledger.note)" });
    expect(run(inv({ type: "non_null", column: "id" } as never)).result!.passed).toBe(true);
    expect(run(inv({ type: "non_null", column: "absent" } as never)).result).toMatchObject({ observed: 3, passed: false });
  });

  it("unique counts every repeat after the first occurrence", () => {
    expect(run(inv({ type: "unique", column: "id" } as never)).result).toMatchObject({ observed: 0, passed: true });
    expect(run(inv({ type: "unique", column: "region" } as never)).result).toMatchObject({ observed: 1, passed: false });
    const triple = new Map(loaded).set("ledger", [{ k: "x" }, { k: "x" }, { k: "x" }, { k: "y" }]);
    expect(run(inv({ type: "unique", column: "k" } as never), triple).result!.observed).toBe(2);
  });

  it("in_set compares by string form, so 1 and \"1\" are the same member, and anything else is a violation", () => {
    expect(run(inv({ type: "in_set", column: "region", allowed: ["eu", "us"] } as never)).result!.passed).toBe(true);
    expect(run(inv({ type: "in_set", column: "region", allowed: ["eu"] } as never)).result).toMatchObject({ observed: 1, passed: false });
    expect(run(inv({ type: "in_set", column: "id", allowed: ["1", 2, 3] } as never)).result!.passed).toBe(true);
  });

  it("a custom description replaces the generated one for every invariant kind", () => {
    for (const invariant of [{ type: "row_count_positive" }, { type: "non_null", column: "id" }, { type: "unique", column: "id" }, { type: "in_set", column: "id", allowed: [] }]) {
      expect(run({ id: "c", kind: "invariant", dataset: "ledger", invariant: invariant as never, description: "mine" }).result!.description).toBe("mine");
    }
  });
});
