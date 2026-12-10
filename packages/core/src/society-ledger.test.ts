import { describe, it, expect } from "vitest";
import { SocietyLedger } from "./society-ledger.js";

describe("SocietyLedger — shared society memory (real state, not a prompt)", () => {
  it("a member's finding becomes available to a later member (no handoff context reset)", () => {
    const ledger = new SocietyLedger();
    ledger.append({ author: "analyst", kind: "finding", content: "the raw axis is wavelength; convert before fitting" });

    // a DIFFERENT member, later, reads the society's accumulated knowledge before acting
    const known = ledger.read({ kind: "finding" });
    expect(known).toHaveLength(1);
    expect(known[0].author).toBe("analyst");
    expect(known[0].content).toContain("convert");
  });

  it("changes the ACTION-SPACE: a member skips an approach a teammate already proved fails", () => {
    const ledger = new SocietyLedger();
    // member A tries an approach and records WHY it failed
    ledger.append({ author: "implementer-1", kind: "failure", content: "byte-surgery on raw HTML fails the reserialize check" });

    // member B decides what to do — and AVOIDS the recorded failure (a real behavior change)
    const wouldTryByteSurgery = !ledger.hasFailureMatching((c) => c.includes("byte-surgery"));
    expect(wouldTryByteSurgery).toBe(false); // B will NOT repeat it — the ledger changed B's action

    // a fresh ledger (no shared memory) would let B repeat the doomed approach
    const empty = new SocietyLedger();
    expect(!empty.hasFailureMatching((c) => c.includes("byte-surgery"))).toBe(true);
  });

  it("GROWTH: knowledge persists across tasks via serialize/load", () => {
    const run1 = new SocietyLedger();
    run1.append({ author: "verifier", kind: "result", content: "verified: conversion = 1e7/x" });
    run1.append({ author: "verifier", kind: "decision", content: "use scipy curve_fit per peak window" });

    // a later task's society resumes with the prior society's knowledge intact
    const run2 = SocietyLedger.load(run1.serialize());
    expect(run2.size).toBe(2);
    expect(run2.read().map((e) => e.content)).toContain("verified: conversion = 1e7/x");
    // and it can keep growing
    run2.append({ author: "analyst", kind: "finding", content: "new finding on task 2" });
    expect(run2.size).toBe(3);
  });

  it("incremental read: a member sees only what is NEW since it last looked", () => {
    const ledger = new SocietyLedger();
    const a = ledger.append({ author: "a", kind: "finding", content: "first" });
    ledger.append({ author: "b", kind: "finding", content: "second" });
    const fresh = ledger.read({ sinceSeq: a.seq });
    expect(fresh.map((e) => e.content)).toEqual(["second"]);
  });

  it("digest renders the accumulated state for context-injection, most-recent first, bounded", () => {
    const ledger = new SocietyLedger();
    ledger.append({ author: "a", kind: "finding", content: "f1" });
    ledger.append({ author: "b", kind: "failure", content: "approach Y failed because Z" });
    ledger.append({ author: "c", kind: "result", content: "r1", refs: ["e0"] });

    const digest = ledger.digest();
    expect(digest).toContain("f1");
    expect(digest).toContain("approach Y failed because Z");
    expect(digest).toContain("refs: e0");
    // most-recent first
    expect(digest.indexOf("r1")).toBeLessThan(digest.indexOf("f1"));
    // bounded
    expect(ledger.digest({ max: 1 }).split("\n").filter((l) => l.trim().startsWith("•"))).toHaveLength(1);
    // kind filter
    expect(ledger.digest({ kinds: ["failure"] })).not.toContain("f1");
  });

  it("validates input — empty author/content and bad kind are rejected", () => {
    const ledger = new SocietyLedger();
    expect(() => ledger.append({ author: "", kind: "finding", content: "x" })).toThrow();
    expect(() => ledger.append({ author: "a", kind: "finding", content: "  " })).toThrow();
    // @ts-expect-error invalid kind
    expect(() => ledger.append({ author: "a", kind: "nope", content: "x" })).toThrow();
  });
});

describe("SocietyLedger hardening", () => {
  const good = { id: "e0", seq: 0, author: "a", kind: "finding", content: "c" };
  const payload = (entries: unknown[], nextSeq?: unknown) => JSON.stringify({ v: 1, entries, nextSeq });

  it.each([
    ["bogus kind", [{ ...good, kind: "bogus" }]],
    ["empty author", [{ ...good, author: "" }]],
    ["non-string content", [{ ...good, content: 42 }]],
    ["bare string entry", ["junk"]],
    ["null entry", [null]],
    ["id/seq mismatch", [{ ...good, id: "e9" }]],
    ["negative seq", [{ ...good, seq: -1, id: "e-1" }]],
    ["fractional seq", [{ ...good, seq: 0.5, id: "e0.5" }]],
    ["duplicate seq", [good, good]],
    ["out-of-order seq", [{ ...good, seq: 1, id: "e1" }, good]],
    ["non-string refs", [{ ...good, refs: [1] }]]
  ])("load rejects %s", (_n, entries) => {
    expect(() => SocietyLedger.load(payload(entries as unknown[], 5))).toThrow(/corrupt ledger payload/);
  });

  it.each([-1, 1.5, "3", null])("load rejects invalid nextSeq %j", (n) => {
    expect(() => SocietyLedger.load(payload([good], n))).toThrow(/corrupt ledger payload/);
  });

  it("a stale nextSeq never reissues an existing id", () => {
    const l = SocietyLedger.load(payload([good, { ...good, id: "e1", seq: 1 }], 0));
    const e = l.append({ author: "b", kind: "result", content: "r" });
    expect(e.id).toBe("e2");
    expect(l.read().map((x) => x.id)).toEqual(["e0", "e1", "e2"]);
  });

  it("round-trips ids, refs and nextSeq exactly", () => {
    const l = new SocietyLedger();
    l.append({ author: "a", kind: "finding", content: "x" });
    l.append({ author: "b", kind: "artifact", content: "f", refs: ["e0", "out/f.txt"] });
    const copy = SocietyLedger.load(l.serialize());
    expect(copy.read()).toEqual(l.read());
    expect(copy.append({ author: "c", kind: "question", content: "q" }).id).toBe("e2");
  });

  it("stored entries cannot be mutated through append/read results", () => {
    const l = new SocietyLedger();
    const e = l.append({ author: "a", kind: "finding", content: "x", refs: ["e0"] });
    expect(() => (e.refs as string[]).push("evil")).toThrow();
    expect(() => ((e as { content: string }).content = "tampered")).toThrow();
    expect(l.read()[0].refs).toEqual(["e0"]);
    expect(l.read()[0].content).toBe("x");
  });

  it("input refs array is copied: later caller mutation does not change the ledger", () => {
    const l = new SocietyLedger();
    const refs = ["e0"];
    l.append({ author: "a", kind: "finding", content: "x", refs });
    refs.push("late");
    expect(l.read()[0].refs).toEqual(["e0"]);
  });

  it("digest max: 0 renders nothing, valid caps keep most recent, invalid throws RangeError", () => {
    const l = new SocietyLedger();
    for (const c of ["one", "two", "three"]) l.append({ author: "a", kind: "finding", content: c });
    expect(l.digest({ max: 0 })).toBe("");
    const d = l.digest({ max: 2 });
    expect(d).toContain("three");
    expect(d).toContain("two");
    expect(d).not.toContain("one");
    for (const bad of [Number.NaN, 1.5, -1, Infinity]) expect(() => l.digest({ max: bad })).toThrow(RangeError);
  });
});
