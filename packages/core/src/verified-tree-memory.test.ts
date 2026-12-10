import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryVerifiedTreeMemory, FileVerifiedTreeMemory, goalKeyOf, inputHashOf, stableKeyHash,
} from "./verified-tree-memory.js";

describe("verified-tree-memory (the compounding ratchet)", () => {
  it("recalls a previously-verified result by (goalKey, inputHash) and bumps hits", () => {
    const m = new InMemoryVerifiedTreeMemory();
    const gk = goalKeyOf("Fit the G peak"), ih = inputHashOf({ data: "x" });
    expect(m.recallVerified(gk, ih)).toBeUndefined();
    m.saveVerified({ goalKey: gk, inputHash: ih, output: { x0: 1580 }, certificateKind: "anchor", evidence: "ok" });
    const rec = m.recallVerified(gk, ih);
    expect(rec?.output).toEqual({ x0: 1580 });
    expect(m.recallVerified(gk, ih)?.hits).toBe(2); // two recalls
  });

  it("does not cross-recall for different inputs (input-sensitive cache)", () => {
    const m = new InMemoryVerifiedTreeMemory();
    const gk = goalKeyOf("g");
    m.saveVerified({ goalKey: gk, inputHash: inputHashOf({ a: 1 }), output: 1, certificateKind: "execute", evidence: "" });
    expect(m.recallVerified(gk, inputHashOf({ a: 2 }))).toBeUndefined();
  });

  it("remembers decompositions and counts reuse of the SAME split", () => {
    const m = new InMemoryVerifiedTreeMemory();
    const gk = goalKeyOf("big task");
    m.saveDecomposition(gk, ["a", "b"]);
    m.saveDecomposition(gk, ["a", "b"]);
    expect(m.recallDecomposition(gk)?.successCount).toBe(2);
    m.saveDecomposition(gk, ["c"]); // different split replaces, count resets
    expect(m.recallDecomposition(gk)?.successCount).toBe(1);
    expect(m.recallDecomposition(gk)?.subgoals).toEqual(["c"]);
  });

  it("file-backed store round-trips across instances (durable across runs)", () => {
    const path = join(mkdtempSync(join(tmpdir(), "omega-vtm-")), "mem.json");
    const a = new FileVerifiedTreeMemory(path, () => "2026-01-01T00:00:00Z");
    a.saveVerified({ goalKey: "gk1", inputHash: "ih1", output: { v: 42 }, certificateKind: "anchor", evidence: "e" });
    a.saveDecomposition("gk1", ["s1", "s2"]);
    const b = new FileVerifiedTreeMemory(path);
    expect(b.recallVerified("gk1", "ih1")?.output).toEqual({ v: 42 });
    expect(b.recallVerified("gk1", "ih1")?.verifiedAt).toBe("2026-01-01T00:00:00Z");
    expect(b.recallDecomposition("gk1")?.subgoals).toEqual(["s1", "s2"]);
  });

  it("stableKeyHash is deterministic and goalKey normalizes whitespace/case", () => {
    expect(stableKeyHash("abc")).toBe(stableKeyHash("abc"));
    expect(goalKeyOf("Fit  the   G Peak")).toBe(goalKeyOf("fit the g peak"));
  });
});
