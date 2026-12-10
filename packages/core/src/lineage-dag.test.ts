import { describe, it, expect } from "vitest";
import { createLineageDag } from "./lineage-dag.js";

describe("lineage-dag — tamper-evident, merge-able lineage", () => {
  it("records genesis / mutation / recombination kinds", () => {
    const dag = createLineageDag();
    dag.add({ id: "g0", parents: [], fitness: 0 });
    dag.add({ id: "m1", parents: ["g0"], fitness: 1 });
    dag.add({ id: "g0b", parents: [], fitness: 0.5 });
    const rec = dag.add({ id: "x", parents: ["m1", "g0b"], fitness: 2 });
    expect(dag.get("g0")?.kind).toBe("genesis");
    expect(dag.get("m1")?.kind).toBe("mutation");
    expect(rec.kind).toBe("recombination");
  });

  it("mergeNodes returns the two-parent recombination crossings", () => {
    const dag = createLineageDag();
    dag.add({ id: "a", parents: [], fitness: 1 });
    dag.add({ id: "b", parents: [], fitness: 1 });
    dag.add({ id: "ab", parents: ["a", "b"], fitness: 3 });
    expect(dag.mergeNodes().map((n) => n.id)).toEqual(["ab"]);
  });

  it("ancestors walks up BOTH parents of a merge", () => {
    const dag = createLineageDag();
    dag.add({ id: "a", parents: [], fitness: 1 });
    dag.add({ id: "b", parents: [], fitness: 1 });
    dag.add({ id: "ab", parents: ["a", "b"], fitness: 3 });
    expect(dag.ancestors("ab").map((n) => n.id).sort()).toEqual(["a", "b"]);
  });

  it("throws on an unknown parent or a duplicate id", () => {
    const dag = createLineageDag();
    dag.add({ id: "a", parents: [], fitness: 1 });
    expect(() => dag.add({ id: "x", parents: ["nope"], fitness: 1 })).toThrow(/unknown parent/);
    expect(() => dag.add({ id: "a", parents: [], fitness: 1 })).toThrow(/duplicate/);
  });

  it("verify() passes for an untampered DAG and detects rewritten history", () => {
    const dag = createLineageDag();
    dag.add({ id: "a", parents: [], fitness: 1 });
    dag.add({ id: "b", parents: ["a"], fitness: 2 });
    expect(dag.verify().ok).toBe(true);
    // tamper: rewrite a node's fitness after the fact
    (dag.nodes()[1] as { fitness: number }).fitness = 999;
    const v = dag.verify();
    expect(v.ok).toBe(false);
    expect(v.tampered).toContain("b");
  });
});
