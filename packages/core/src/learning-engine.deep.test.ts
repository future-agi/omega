// ContinualLearningEngine hardening: the capture gate, the promotion rules, evidence counting under
// concurrency, and the invariants that must hold for any input (property loops).
import { describe, expect, it } from "vitest";
import {
  ContinualLearningEngine,
  InMemoryLearningStore,
  createLearningSignalsFromExperience,
  normalizeLearningPolicy,
  type LearningExperience
} from "./learning.js";
import type { AgentSpec, LearningPolicy, LearningSignal, MemoryRecord, ToolResult } from "./types.js";

type Write = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

const agentWith = (learning?: LearningPolicy, id = "a1"): AgentSpec =>
  ({ id, name: id, instructions: "x", model: "echo:t", ...(learning !== undefined ? { learning } : {}) }) as AgentSpec;

function engine(): { engine: ContinualLearningEngine; store: InMemoryLearningStore; writes: Write[] } {
  const store = new InMemoryLearningStore();
  const writes: Write[] = [];
  return {
    store,
    writes,
    engine: new ContinualLearningEngine({
      store,
      writeMemory: async (w) => {
        writes.push(w);
        return { ...w, id: `m${writes.length}`, createdAt: "t", updatedAt: "t" };
      }
    })
  };
}

const sig = (over: Partial<LearningSignal> = {}): LearningSignal => ({ kind: "fact", content: "lesson one", confidence: 0.9, ...over });
const auto = (over: Partial<LearningPolicy> = {}): LearningPolicy => ({ mode: "automatic", ...over });

describe("capture gate", () => {
  it("a confidence exactly at minConfidence is captured, one epsilon below is dropped", async () => {
    const { engine: e, store } = engine();
    const a = agentWith({ mode: "candidate", minConfidence: 0.6 });
    expect(await e.captureSignal(a, sig({ confidence: 0.6 }))).toBeDefined();
    expect(await e.captureSignal(a, sig({ confidence: 0.5999999 }))).toBeUndefined();
    expect(await store.list("a1")).toHaveLength(1);
  });

  it("non-finite confidence never clears the floor, whatever the floor is", async () => {
    const { engine: e, store, writes } = engine();
    for (const c of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(await e.captureSignal(agentWith(auto({ minConfidence: 0 })), sig({ confidence: c }))).toBeUndefined();
    }
    expect(await store.list()).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it("an empty or whitespace-only lesson is never captured or written to memory", async () => {
    const { engine: e, store, writes } = engine();
    for (const content of ["", "   ", "\n\t"]) {
      expect(await e.captureSignal(agentWith(auto()), sig({ content }))).toBeUndefined();
    }
    expect(await store.list()).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it("a stored item's confidence stays inside [0, 1] even for an out-of-range signal", async () => {
    const { engine: e } = engine();
    const item = await e.captureSignal(agentWith({ mode: "candidate" }), sig({ confidence: 7 }));
    expect(item!.confidence).toBeLessThanOrEqual(1);
    expect(item!.confidence).toBeGreaterThanOrEqual(0);
  });

  it("mode off captures nothing; candidate and supervised keep a candidate and write no memory", async () => {
    for (const mode of ["candidate", "supervised"] as const) {
      const { engine: e, writes } = engine();
      const item = await e.captureSignal(agentWith({ mode }), sig());
      expect(item).toMatchObject({ status: "candidate", evidenceCount: 1 });
      expect(writes).toHaveLength(0);
    }
    const { engine: e, store } = engine();
    expect(await e.captureSignal(agentWith({ mode: "off" }), sig())).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  it("an agent with no learning policy defaults to candidate mode (nothing promoted behind the owner's back)", async () => {
    const { engine: e, writes } = engine();
    const item = await e.captureSignal(agentWith(), sig());
    expect(item?.status).toBe("candidate");
    expect(writes).toHaveLength(0);
  });
});

describe("review and block rules", () => {
  it("review follows the signal's TAGS (the documented contract): untagged safety and procedure signals default to their kind as the tag and are held; a custom tag list replaces that", async () => {
    for (const kind of ["safety", "procedure"] as const) {
      const { engine: e, writes } = engine();
      const held = await e.captureSignal(agentWith(auto()), sig({ kind }));
      expect(held?.status, kind).toBe("candidate");
      expect(held?.metadata).toMatchObject({ reviewRequired: true });
      expect(writes, kind).toHaveLength(0);
      const tagged = await e.captureSignal(agentWith(auto()), sig({ kind, content: `${kind} tagged`, tags: ["safety"] }));
      expect(tagged?.status, kind).toBe("candidate");
      // The documented contract is by tag: an explicit tag list that names neither is not held.
      const custom = await e.captureSignal(agentWith(auto()), sig({ kind, content: `${kind} custom`, tags: ["testing"] }));
      expect(custom?.status, kind).toBe("promoted");
    }
  });

  it("reviewRequiredFor: [] lets those kinds auto-promote; a custom entry holds its own tag", async () => {
    const { engine: e, writes } = engine();
    expect((await e.captureSignal(agentWith(auto({ reviewRequiredFor: [] })), sig({ kind: "safety", tags: ["safety"] })))?.status).toBe("promoted");
    expect(writes).toHaveLength(1);
    const held = await e.captureSignal(agentWith(auto({ reviewRequiredFor: ["billing"] }), "a2"), sig({ tags: ["billing"] }));
    expect(held?.status).toBe("candidate");
  });

  it("every non-promotable marker holds the item as a candidate and makes promote() refuse", async () => {
    for (const marker of ["noPromote", "omegaNoPromote", "benchmarkPrivate", "containsTaskPrivateData"]) {
      const { engine: e, writes } = engine();
      const item = await e.captureSignal(agentWith(auto()), sig({ metadata: { [marker]: true } }));
      expect(item?.status, marker).toBe("candidate");
      await expect(e.promote(agentWith(auto()), item!)).rejects.toThrow(/non-promotable/);
      expect(writes, marker).toHaveLength(0);
    }
    const { engine: e } = engine();
    const item = await e.captureSignal(agentWith(auto()), sig({ metadata: { promotionAllowed: false } }));
    expect(item?.status).toBe("candidate");
  });

  it("a rejected item can never be promoted, and promoting an already-promoted item writes no second memory", async () => {
    const { engine: e, store, writes } = engine();
    const a = agentWith({ mode: "candidate" });
    const item = (await e.captureSignal(a, sig()))!;
    const rejected = await store.update({ ...item, status: "rejected" });
    await expect(e.promote(a, rejected)).rejects.toThrow(/rejected/);
    expect(writes).toHaveLength(0);
    const promoted = await e.promote(a, item);
    expect(promoted.status).toBe("promoted");
    const again = await e.promote(a, promoted);
    expect(again.status).toBe("promoted");
    expect(writes).toHaveLength(1);
  });
});

describe("promotion", () => {
  it("writes the memory with the learned tag, kind mapped from the signal, importance inside [0.4, 1], and a back-reference", async () => {
    const cases: Array<[LearningSignal["kind"], string]> = [["fact", "semantic"], ["preference", "preference"], ["tool_success", "episodic"], ["tool_failure", "episodic"], ["user_correction", "procedural"]];
    for (const [kind, memKind] of cases) {
      const { engine: e, writes } = engine();
      const item = await e.captureSignal(agentWith(auto({ reviewRequiredFor: [] })), sig({ kind, confidence: 0.56, tags: [kind] }));
      expect(item?.status, kind).toBe("promoted");
      expect(writes[0], kind).toMatchObject({ kind: memKind, scope: "agent", agentId: "a1", content: "lesson one" });
      expect(writes[0]!.tags).toEqual(["learned", kind]);
      expect(writes[0]!.importance).toBeGreaterThanOrEqual(0.4);
      expect(writes[0]!.importance).toBeLessThanOrEqual(1);
      expect(writes[0]!.metadata).toMatchObject({ learningItemId: item!.id, status: "promoted" });
    }
  });

  it("a global scope is accepted; workspace, org, user and session scopes are refused with the setting named", async () => {
    const { engine: e, writes } = engine();
    expect((await e.captureSignal(agentWith(auto({ scopes: ["global"], reviewRequiredFor: [] })), sig()))?.scope).toBe("global");
    for (const scope of ["workspace", "organization", "user", "session"] as const) {
      const { engine: e2, store, writes: w2 } = engine();
      await expect(e2.captureSignal(agentWith(auto({ scopes: [scope as never], reviewRequiredFor: [] })), sig())).rejects.toThrow(new RegExp(`scope "${scope}" cannot be promoted`));
      expect(w2).toHaveLength(0);
      expect((await store.list()).some((i) => i.status === "promoted")).toBe(false);
    }
    expect(writes).toHaveLength(1);
  });

  it("promoteAfter N: the first N-1 sightings stay approved with a rising count, the Nth promotes once, one memory", async () => {
    const { engine: e, store, writes } = engine();
    const a = agentWith(auto({ promoteAfter: 3, reviewRequiredFor: [] }));
    const seen: Array<[string, number]> = [];
    for (let i = 0; i < 3; i += 1) {
      const item = (await e.captureSignal(a, sig()))!;
      seen.push([item.status, item.evidenceCount]);
    }
    expect(seen.map(([s]) => s)).toEqual(["approved", "approved", "promoted"]);
    expect(seen[0]![1]).toBe(1);
    expect(seen[1]![1]).toBe(2);
    expect(writes).toHaveLength(1);
    expect(await store.list("a1")).toHaveLength(1);
  });

  it("on the promoteAfter path the engine's kind and source win over the caller's metadata", async () => {
    const { engine: e, store } = engine();
    await e.captureSignal(agentWith(auto({ promoteAfter: 2, reviewRequiredFor: [] })), sig({ metadata: { kind: "forged", source: "forged" } }));
    const [item] = await store.list();
    expect(item!.metadata?.kind).not.toBe("forged");
    expect(item!.metadata?.source).not.toBe("forged");
  });

  it("evidence is per agent and per content: another agent's sighting or a different lesson does not count", async () => {
    const { engine: e, store, writes } = engine();
    const policy = auto({ promoteAfter: 2, reviewRequiredFor: [] });
    await e.captureSignal(agentWith(policy, "a1"), sig());
    await e.captureSignal(agentWith(policy, "a2"), sig());
    await e.captureSignal(agentWith(policy, "a1"), sig({ content: "another lesson" }));
    expect(writes).toHaveLength(0);
    expect((await store.list()).map((i) => i.evidenceCount)).toEqual([1, 1, 1]);
  });

  it("concurrent sightings of one lesson are all counted: promoteAfter 3 with 3 parallel captures promotes exactly once", async () => {
    const { engine: e, store, writes } = engine();
    const a = agentWith(auto({ promoteAfter: 3, reviewRequiredFor: [] }));
    await Promise.all([e.captureSignal(a, sig()), e.captureSignal(a, sig()), e.captureSignal(a, sig())]);
    const items = await store.list("a1");
    expect(items).toHaveLength(1);
    expect(items[0]!.status).toBe("promoted");
    expect(writes).toHaveLength(1);
  });

  it("a memory write that is skipped leaves the item approved, and the next sighting retries the promotion", async () => {
    const store = new InMemoryLearningStore();
    let allow = false;
    const writes: Write[] = [];
    const e = new ContinualLearningEngine({
      store,
      writeMemory: async (w) => {
        if (!allow) return undefined;
        writes.push(w);
        return { ...w, id: "m", createdAt: "t", updatedAt: "t" };
      }
    });
    const a = agentWith(auto({ reviewRequiredFor: [] }));
    expect((await e.captureSignal(a, sig()))?.status).toBe("approved");
    allow = true;
    const items = await store.list("a1");
    expect((await e.promote(a, items[0]!)).status).toBe("promoted");
    expect(writes).toHaveLength(1);
  });
});

describe("tool results and experiences", () => {
  const result = (ok: boolean, over: Partial<ToolResult> = {}): ToolResult => ({ id: "c1", name: "fs.read", ok, output: null, ...(ok ? {} : { error: "ENOENT" }), ...over }) as ToolResult;

  it("captureToolResults: failures weigh 0.72 and carry the error, successes 0.62; minConfidence 0.7 keeps only the failure", async () => {
    const { engine: e } = engine();
    const both = await e.captureToolResults(agentWith({ mode: "candidate" }), [result(true), result(false)]);
    expect(both.map((i) => i.confidence)).toEqual([0.62, 0.72]);
    expect(both[1]!.content).toContain("ENOENT");
    expect(both[1]!.tags).toEqual(["tool", "fs.read", "failure"]);
    const { engine: e2 } = engine();
    const only = await e2.captureToolResults(agentWith({ mode: "candidate", minConfidence: 0.7 }), [result(true), result(false)]);
    expect(only).toHaveLength(1);
    expect(only[0]!.metadata).toMatchObject({ kind: "tool_failure" });
  });

  it("a failure with no error text still says it failed", async () => {
    const { engine: e } = engine();
    const [item] = await e.captureToolResults(agentWith({ mode: "candidate" }), [result(false, { error: undefined })]);
    expect(item!.content).toContain("unknown error");
  });

  it("human feedback and governance reviews are never auto-promoted, even in automatic mode", async () => {
    for (const kind of ["human_feedback", "governance_review", "management_retrospective", "mythic_pattern"] as const) {
      const { engine: e, writes } = engine();
      const items = await e.captureExperience(agentWith(auto()), { kind, summary: "s", lesson: "learn this", confidence: 0.95 });
      expect(items[0]?.status, kind).toBe("candidate");
      expect(writes, kind).toHaveLength(0);
    }
  });

  it("the correction wins over the lesson, which wins over the summary; confidence is bounded and defaulted by kind", () => {
    const base: LearningExperience = { kind: "task_attempt", summary: "S" };
    expect(createLearningSignalsFromExperience({ ...base, lesson: "L", correction: "C" })[0]!.content).toBe("C");
    expect(createLearningSignalsFromExperience({ ...base, lesson: "L" })[0]!.content).toBe("L");
    expect(createLearningSignalsFromExperience(base)[0]!.content).toBe("S");
    expect(createLearningSignalsFromExperience({ ...base, confidence: 9 })[0]!.confidence).toBe(1);
    expect(createLearningSignalsFromExperience({ ...base, confidence: -3 })[0]!.confidence).toBe(0);
    expect(createLearningSignalsFromExperience({ ...base, confidence: Number.NaN })[0]!.confidence).toBe(0);
    expect(createLearningSignalsFromExperience({ kind: "human_feedback", summary: "s" })[0]!.confidence).toBe(0.82);
    expect(createLearningSignalsFromExperience({ kind: "evaluation", summary: "s" })[0]!.confidence).toBe(0.76);
    expect(createLearningSignalsFromExperience({ kind: "mythic_pattern", summary: "s" })[0]!.confidence).toBe(0.58);
  });

  it("a signal derived from a reviewed experience cannot be turned promotable by the caller's metadata alone", () => {
    const [s] = createLearningSignalsFromExperience({ kind: "human_feedback", summary: "s" });
    expect(s!.metadata).toMatchObject({ reviewRequired: true, promotionAllowed: false });
  });
});

describe("invariants over many inputs", () => {
  it("whatever the policy and signal, a promoted item always has exactly one memory write, and nothing promotes below the floor", async () => {
    const modes = ["off", "candidate", "supervised", "automatic"] as const;
    const kinds = ["fact", "preference", "procedure", "safety", "tool_failure", "user_correction"] as const;
    let seed = 7;
    const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    for (let n = 0; n < 200; n += 1) {
      const { engine: e, store, writes } = engine();
      const policy: LearningPolicy = {
        mode: modes[Math.floor(rnd() * 4)]!,
        minConfidence: Math.round(rnd() * 100) / 100,
        promoteAfter: 1 + Math.floor(rnd() * 3),
        reviewRequiredFor: rnd() < 0.5 ? [] : ["safety", "procedure"]
      };
      const a = agentWith(policy);
      const floor = normalizeLearningPolicy(policy).minConfidence;
      for (let k = 0; k < 4; k += 1) {
        const confidence = rnd() < 0.1 ? Number.NaN : Math.round(rnd() * 120) / 100 - 0.1;
        const kind = kinds[Math.floor(rnd() * kinds.length)]!;
        await e.captureSignal(a, sig({ kind, content: `lesson ${Math.floor(rnd() * 2)}`, confidence, tags: rnd() < 0.5 ? [kind] : ["x"] }));
      }
      const items = await store.list();
      const promoted = items.filter((i) => i.status === "promoted");
      expect(writes.length, JSON.stringify(policy)).toBe(promoted.length);
      for (const i of items) {
        expect(Number.isFinite(i.confidence)).toBe(true);
        expect(i.confidence).toBeGreaterThanOrEqual(floor);
      }
      if (policy.mode !== "automatic") expect(promoted).toEqual([]);
      if (policy.mode === "off") expect(items).toEqual([]);
    }
  });
});
