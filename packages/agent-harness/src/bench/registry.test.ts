import { describe, expect, it } from "vitest";
import * as benchBarrel from "./index.js";
import * as rootBarrel from "../index.js";
import { createWiredBench } from "./adapters/index.js";
import { BENCH_REGISTRY, findBenchEntry, wiredBenches } from "./registry.js";

describe("bench registry", () => {
  it("ids are unique and every entry states what it measures and why", () => {
    expect(new Set(BENCH_REGISTRY.map((e) => e.id)).size).toBe(BENCH_REGISTRY.length);
    for (const e of BENCH_REGISTRY) {
      expect(e.measures.length, e.id).toBeGreaterThan(10);
      expect(e.rationale.length, e.id).toBeGreaterThan(10);
    }
  });

  it("every planned entry carries an integration note; wired ones do not need one", () => {
    for (const e of BENCH_REGISTRY.filter((x) => x.status === "planned")) expect(e.integration, e.id).toBeTruthy();
  });

  it("findBenchEntry resolves ids and returns undefined for unknown", () => {
    expect(findBenchEntry("tb2")?.requires).toEqual(["docker", "dataset"]);
    expect(findBenchEntry("smoke")?.requires).toEqual([]);
    expect(findBenchEntry("nope")).toBeUndefined();
  });

  it("the wired set is exactly the set createWiredBench can construct (registry cannot lie)", () => {
    const wired = wiredBenches().map((e) => e.id);
    expect(wired).toEqual(["smoke", "tb2", "coding-local", "toolcall"]);
    for (const id of wired) {
      const w = createWiredBench(id);
      expect(w.adapter.id).toBe(id);
      expect(w.adapter.category).toBe(findBenchEntry(id)!.category);
      expect([...w.adapter.requires]).toEqual([...findBenchEntry(id)!.requires]);
    }
    for (const e of BENCH_REGISTRY.filter((x) => x.status === "planned")) {
      expect(() => createWiredBench(e.id), e.id).toThrow(/No adapter wired/);
    }
  });
});

describe("barrels", () => {
  it("the root barrel re-exports the agent and bench surfaces the docs and TUI import", () => {
    for (const name of ["createHarnessAgent", "resolveProfile", "listModelVendors", "runBench", "scoreRun", "BENCH_REGISTRY", "renderMarkdown", "writeReport", "buildFailureReport", "createWiredBench"]) {
      expect(typeof (rootBarrel as Record<string, unknown>)[name] === "function" || Array.isArray((rootBarrel as Record<string, unknown>)[name]), name).toBe(true);
    }
    expect(benchBarrel.BENCH_REGISTRY).toBe(BENCH_REGISTRY);
    expect(rootBarrel.BENCH_REGISTRY).toBe(BENCH_REGISTRY);
  });
});
