import { describe, it, expect } from "vitest";
import {
  createAntiThrashGuard,
  failureSignature,
  jaccard,
  OMEGA_ANTI_THRASH_PROTOCOL,
  type AntiThrashAssessment,
} from "./anti-thrash-guard.js";

describe("jaccard — set similarity", () => {
  it("is 1 for identical non-empty sets and 0 for disjoint", () => {
    expect(jaccard(new Set(["a", "b", "c"]), new Set(["a", "b", "c"]))).toBe(1);
    expect(jaccard(new Set(["a", "b"]), new Set(["c", "d"]))).toBe(0);
  });

  it("computes |A∩B| / |A∪B| for partial overlap", () => {
    // {a,b,c} vs {b,c,d}: intersection {b,c}=2, union {a,b,c,d}=4 ⇒ 0.5
    expect(jaccard(new Set(["a", "b", "c"]), new Set(["b", "c", "d"]))).toBe(0.5);
  });

  it("treats an empty signature as never-the-same (0)", () => {
    expect(jaccard(new Set(), new Set(["a"]))).toBe(0);
    expect(jaccard(new Set(["a"]), new Set())).toBe(0);
    expect(jaccard(new Set(), new Set())).toBe(0);
  });
});

describe("failureSignature — numbers/paths are ignored so same-shaped errors match", () => {
  it("two errors differing only by path and line number produce the SAME signature", () => {
    const a = failureSignature("AssertionError: expected value mismatch at /home/user/foo.py line 42");
    const b = failureSignature("AssertionError: expected value mismatch at /var/lib/bar.py line 99");
    expect([...a].sort()).toEqual([...b].sort());
    expect(jaccard(a, b)).toBe(1);
  });

  it("drops digit runs, path tokens, punctuation, and short stop-tokens", () => {
    const s = failureSignature("Error 500: timeout at /opt/app/run.sh after 30s");
    // numbers (500, 30), the path token, and short words (<=3 chars like 'at') are gone.
    expect(s.has("error")).toBe(true);
    expect(s.has("timeout")).toBe(true);
    expect(s.has("after")).toBe(true);
    expect(s.has("500")).toBe(false);
    expect(s.has("at")).toBe(false);
    // no token retains the path components.
    expect(s.has("opt")).toBe(false);
    expect(s.has("app")).toBe(false);
  });

  it("genuinely different failures have low similarity", () => {
    const compile = failureSignature("SyntaxError unexpected token while parsing module header");
    const runtime = failureSignature("ConnectionRefused database socket unreachable on startup");
    expect(jaccard(compile, runtime)).toBeLessThan(0.9);
  });
});

const IDENTICAL = "AssertionError expected 200 but received 500 from handler endpoint";
const VARIANT = "AssertionError expected 201 but received 503 from handler endpoint"; // same shape (numbers stripped)
const DIFFERENT = "ImportError cannot resolve module dependency missing package install";

const isContinue = (a: AntiThrashAssessment) => {
  expect(a.thrashing).toBe(false);
  expect(a.recommendation).toBe("continue");
};

describe("createAntiThrashGuard — DEFAULT (disabled) is inert", () => {
  it("never reports thrashing even on many identical repeats", () => {
    const guard = createAntiThrashGuard(); // no opts ⇒ disabled
    expect(guard.enabled).toBe(false);
    for (let i = 0; i < 10; i += 1) {
      const a = guard.record(IDENTICAL);
      isContinue(a);
      expect(a.convergenceConfidence).toBe(0);
    }
  });

  it("explicit enabled:false is also inert", () => {
    const guard = createAntiThrashGuard({ enabled: false, similarityThreshold: 0.1, repeatsBeforeEscalate: 1 });
    expect(guard.enabled).toBe(false);
    isContinue(guard.record(IDENTICAL));
    isContinue(guard.record(IDENTICAL));
  });
});

describe("createAntiThrashGuard — ENABLED escalates only after N consecutive near-identical failures", () => {
  it("recommends 'escalate' exactly on the Nth near-identical failure, not before", () => {
    const guard = createAntiThrashGuard({ enabled: true, repeatsBeforeEscalate: 3, similarityThreshold: 0.9 });
    // failure 1: lone failure, nothing to compare ⇒ continue, confidence 0.
    const a1 = guard.record(IDENTICAL);
    isContinue(a1);
    expect(a1.convergenceConfidence).toBe(0);
    // failure 2: near-identical (same shape) ⇒ run length 2, still continue.
    const a2 = guard.record(VARIANT);
    isContinue(a2);
    expect(a2.convergenceConfidence).toBeGreaterThan(0);
    expect(a2.convergenceConfidence).toBeLessThan(1);
    // failure 3: third consecutive near-identical ⇒ THRASHING ⇒ escalate, confidence 1.
    const a3 = guard.record(IDENTICAL);
    expect(a3.thrashing).toBe(true);
    expect(a3.recommendation).toBe("escalate");
    expect(a3.convergenceConfidence).toBe(1);
  });

  it("a DIFFERENT failure resets the streak (information gained) and stays 'continue'", () => {
    const guard = createAntiThrashGuard({ enabled: true, repeatsBeforeEscalate: 3 });
    guard.record(IDENTICAL); // run 1
    guard.record(IDENTICAL); // run 2
    // a genuinely different failure ⇒ run resets to 1 ⇒ NOT thrashing.
    const reset = guard.record(DIFFERENT);
    isContinue(reset);
    expect(reset.convergenceConfidence).toBe(0);
    // one more near-identical-to-the-new-one only gets us to run 2 ⇒ still continue.
    isContinue(guard.record(DIFFERENT));
  });

  it("is HARD to trip: a high threshold means near-but-not-identical failures do NOT count as repeats", () => {
    const guard = createAntiThrashGuard({ enabled: true, repeatsBeforeEscalate: 2, similarityThreshold: 0.95 });
    // partially-overlapping failures (jaccard < 0.95) never build a run ⇒ never escalate.
    isContinue(guard.record("alpha beta gamma delta epsilon"));
    isContinue(guard.record("alpha beta gamma zeta theta")); // shares 3 of ~7 ⇒ < 0.95
    isContinue(guard.record("alpha beta kappa lambda omega"));
  });

  it("reset() forgets the streak so escalation needs a fresh run", () => {
    const guard = createAntiThrashGuard({ enabled: true, repeatsBeforeEscalate: 2 });
    guard.record(IDENTICAL); // run 1
    guard.reset();
    // after reset this is a fresh lone failure (run 1), not run 2 ⇒ no escalate.
    isContinue(guard.record(IDENTICAL));
    // now the next near-identical reaches run 2 ⇒ escalate.
    expect(guard.record(IDENTICAL).recommendation).toBe("escalate");
  });
});

describe("createAntiThrashGuard — NEVER recommends 'stop' (escalate-only, no give-up)", () => {
  it("only ever emits 'continue' or 'escalate' across a long mixed stream", () => {
    const guard = createAntiThrashGuard({ enabled: true, repeatsBeforeEscalate: 2, similarityThreshold: 0.9 });
    const stream = [IDENTICAL, IDENTICAL, VARIANT, DIFFERENT, DIFFERENT, IDENTICAL, "totally novel failure here"];
    for (const f of stream) {
      const rec = guard.record(f).recommendation;
      expect(["continue", "escalate"]).toContain(rec);
      expect(rec).not.toBe("stop");
    }
  });

  it("exposes the protocol tag", () => {
    expect(OMEGA_ANTI_THRASH_PROTOCOL).toBe("omega-anti-thrash-guard/v0");
  });
});
