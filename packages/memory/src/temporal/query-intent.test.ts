import { beforeAll, describe, expect, it } from "vitest";
import { currentAsOf, evaluateTemporalVisibility } from "./visibility.js";
import type { MemoryAsOf } from "../types.js";
import type { TemporalQueryOptions, TemporalQueryPlan, TemporalInterval } from "./query-intent.js";

// A nonliteral, guarded import lets the base report each case rather than one import failure.
let module: typeof import("./query-intent.js") | undefined;
beforeAll(async () => {
  const path = "./query-intent.ts";
  try {
    module = await import(/* @vite-ignore */ path);
  } catch {
    module = undefined;
  }
});
function api() {
  expect(module, "the new temporal planner module must load").toBeDefined();
  return module!;
}
const N = "2026-04-01T00:00:00Z";
const JAN = "2026-01-15T00:00:00Z";
const FEB = "2026-02-15T00:00:00Z";
const defaults = { mode: "deterministic", reference: N, timezone: "UTC" } as const;
function plan(text: string, options: Partial<TemporalQueryOptions> = {}) {
  return api().planTemporalQuery(text, { ...defaults, ...options });
}
function axes(result: TemporalQueryPlan) {
  if (result.kind !== "state-as-of") throw new Error(`Expected state plan, got ${result.kind}`);
  return result.asOf;
}
function historical(instant: string) {
  return `What held at ${instant} according to what is known at N?`;
}
type Envelope = NonNullable<Parameters<typeof evaluateTemporalVisibility>[0]>;
// Only the fields consumed by the existing visibility law are material to this fixture.
const F0 = {
  validFrom: "2026-01-01T00:00:00Z", recordedAt: "2026-01-02T00:00:00Z",
  validTo: "2026-02-01T00:00:00Z", invalidatedAt: "2026-03-01T00:00:00Z",
  supersededBy: "F1", coverage: "asserted"
} as Envelope;
const F1 = {
  validFrom: "2026-02-01T00:00:00Z", recordedAt: "2026-03-01T00:00:00Z", coverage: "asserted"
} as Envelope;
const E: TemporalInterval = {
  start: "2026-02-10T00:00:00Z", end: "2026-02-21T00:00:00Z",
  startInclusive: true, endInclusive: false, precision: "day", uncertain: true
};
const anchor = { label: "the inspection", sourceId: "synthetic:E", interval: E };
function eligible(asOf: MemoryAsOf) {
  return ([['F0', F0], ['F1', F1], ['U', undefined]] as const)
    .filter(([, envelope]) => evaluateTemporalVisibility(envelope, asOf).visible)
    .map(([id]) => id);
}
// Scripted event seam, NOT production retrieval. It receives already-admitted candidates.
function eventVerdict(result: TemporalQueryPlan, occurrence?: TemporalInterval) {
  if (result.kind !== "event-range") throw new Error("Expected event plan");
  if (!occurrence) return "unknown";
  const a = Date.parse(occurrence.start), b = Date.parse(occurrence.end);
  const c = Date.parse(result.bound.start), d = Date.parse(result.bound.end);
  if (result.relation === "before") {
    if (b < c || (b === c && !occurrence.endInclusive)) return "confirmed";
    if (a >= d) return "outside";
  } else {
    if (a > d || (a === d && !result.bound.endInclusive)) return "confirmed";
    if (b <= c) return "outside";
  }
  return "possible";
}

describe("temporal query intent", () => {
  it("defaults to off without reading reference", () => {
    const result = api().planTemporalQuery(historical(FEB), {
      get reference(): string { throw new Error("off must not parse"); }
    });
    expect(result).toMatchObject({ kind: "passthrough", intent: "off", text: historical(FEB) });
    expect(result).not.toHaveProperty("asOf");
  });
  it("preserves current queries without injecting an asOf", () => {
    const result = plan("What is the policy now?");
    expect(result).toMatchObject({ kind: "passthrough", intent: "current-state", unknownTime: "retain" });
    expect(result).not.toHaveProperty("asOf");
    expect(eligible(currentAsOf(N))).toEqual(["F1", "U"]);
  });
  it("selects the original historical state using present knowledge", () => {
    const result = plan(historical(JAN));
    expect(axes(result)).toEqual({ validTime: JAN, transactionTime: N });
    expect(eligible(axes(result))).toEqual(["F0", "U"]);
  });
  it("selects the corrected historical state using present knowledge", () => {
    const result = plan(historical(FEB));
    expect(axes(result)).toEqual({ validTime: FEB, transactionTime: N });
    expect(eligible(axes(result))).toEqual(["F1", "U"]);
  });
  it("replays past belief without leaking a later learned end", () => {
    const result = plan(`What did we believe at ${FEB} about the policy then?`);
    expect(axes(result)).toEqual({ validTime: FEB, transactionTime: FEB });
    expect(eligible(axes(result))).toEqual(["F0", "U"]);
  });
  it("preserves distinct world and belief instants", () => {
    const later = "2026-02-20T00:00:00Z";
    const result = plan(`What did we believe at ${FEB} about the policy at ${later}?`);
    expect(axes(result)).toEqual({ validTime: later, transactionTime: FEB });
    expect(eligible(axes(result))).toEqual(["F0", "U"]);
  });
  it("detects the missing transactionTime regression with a deliberate mutant", () => {
    const result = plan(historical(FEB));
    expect(axes(result).transactionTime).toBe(N);
    expect(eligible(axes(result))).toEqual(["F1", "U"]);
    expect(eligible({ validTime: axes(result).validTime })).toEqual(["F0", "U"]);
  });
  it("respects the half open successor valid-time boundary", () => {
    const result = plan(historical("2026-02-01T00:00:00Z"));
    expect(eligible(axes(result))).toEqual(["F1", "U"]);
  });
  it("respects the inclusive successor knowledge boundary", () => {
    const result = plan(`What did we believe at 2026-03-01T00:00:00Z about the policy at ${FEB}?`);
    expect(eligible(axes(result))).toEqual(["F1", "U"]);
  });
  it("distinguishes source retraction from supersession", () => {
    const withdrawn = { ...F1, invalidatedAt: "2026-03-15T00:00:00Z" };
    const before = plan("What did we believe at 2026-03-14T00:00:00Z about the policy then?");
    const after = plan("What did we believe at 2026-03-15T00:00:00Z about the policy then?");
    expect(evaluateTemporalVisibility(withdrawn, axes(before)).visible).toBe(true);
    expect(evaluateTemporalVisibility(withdrawn, axes(after)).reason).toBe("no-longer-believed");
  });
  it("preserves explicit caller axes including the legacy partial default", () => {
    const asOf = { validTime: FEB };
    const result = plan(historical(FEB), { asOf });
    expect(result).toMatchObject({ kind: "passthrough", intent: "explicit-as-of", reason: "caller-as-of-defaults-transaction-to-valid" });
    expect(result.kind === "passthrough" && result.asOf).toBe(asOf);
    expect(eligible(asOf)).toEqual(["F0", "U"]);
  });
  it("does not repair or validate explicit caller axes", () => {
    const asOf = { validTime: "caller-invalid", transactionTime: "also-invalid" };
    const result = plan(historical(FEB), { asOf, reference: undefined });
    expect(result.kind === "passthrough" && result.asOf).toBe(asOf);
    expect(result.reason).toBe("caller-as-of");
  });
  it("preserves quoted and opaque exact lookup unless composition is requested", () => {
    expect(plan('"What held at 2026-02-15T00:00:00Z?"').kind).toBe("passthrough");
    expect(plan("policy_abc-123").kind).toBe("passthrough");
    expect(plan(historical(FEB), { exactLookup: true }).kind).toBe("passthrough");
    expect(plan(historical(FEB), { exactLookup: true, composeExact: true }).kind).toBe("state-as-of");
  });
  it("reports event before as an unexecuted range and retains unknown time", () => {
    const result = plan("Did the inspection occur before 2026-02-25T00:00:00Z?");
    expect(result).toMatchObject({ kind: "event-range", relation: "before", inclusive: false,
      execution: "event-range-not-executed", unknownTime: "retain" });
    expect(result).not.toHaveProperty("asOf");
    expect(eventVerdict(result, E)).toBe("confirmed");
    expect(eventVerdict(result)).toBe("unknown");
  });
  it("reports event after without using recording time as occurrence time", () => {
    const result = plan("Did the inspection occur after 2026-02-05T00:00:00Z?");
    expect(eventVerdict(result, E)).toBe("confirmed");
    expect(eventVerdict(result)).toBe("unknown");
    expect(result).not.toHaveProperty("asOf");
  });
  it("retains an uncertain event interval crossing the requested boundary", () => {
    const result = plan("Did the inspection occur before 2026-02-15T00:00:00Z?");
    expect(eventVerdict(result, E)).toBe("possible");
    expect(eventVerdict(result)).toBe("unknown");
    expect(result.unknownTime).toBe("retain");
  });
  it("keeps cited uncertain anchor bounds without inventing an occurrence date", () => {
    const result = plan("What happened before the inspection?", { anchors: [anchor] });
    expect(result).toMatchObject({ kind: "event-range", bound: E, anchorSourceId: "synthetic:E" });
    expect(result).not.toHaveProperty("asOf");
    expect(E.start).not.toBe(E.end);
  });
  it("falls back for missing ambiguous or invalid event anchors", () => {
    const text = "What happened before the inspection?";
    expect(plan(text).kind).toBe("unresolved");
    expect(plan(text, { anchors: [anchor, anchor] }).kind).toBe("unresolved");
    const invalid = { ...anchor, interval: { ...E, end: E.start } };
    expect(plan(text, { anchors: [invalid] }).kind).toBe("unresolved");
    expect(plan(text, { anchors: [{ ...anchor, sourceId: "" }] }).kind).toBe("unresolved");
  });
  it("preserves last month precision without reducing a state period to midnight", () => {
    const result = plan("What held last month?");
    expect(result).toMatchObject({ kind: "unresolved", intent: "state-period", reason: "state-period-not-executed",
      period: { start: "2026-03-01T00:00:00Z", end: N, precision: "month", uncertain: false } });
    expect(result).not.toHaveProperty("asOf");
  });
  it("preserves day month and year precision in state period requests", () => {
    for (const [token, precision] of [["2026-02-15", "day"], ["2026-02", "month"], ["2026", "year"]]) {
      const result = plan(`What held at ${token}?`);
      expect(result).toMatchObject({ kind: "unresolved", period: { precision } });
      expect(result).not.toHaveProperty("asOf");
    }
  });
  it("rejects invalid calendar dates and accepts a real leap day", () => {
    expect(plan(historical("2026-02-31T00:00:00Z")).kind).toBe("unresolved");
    expect(plan(historical("2026-02-29T00:00:00Z")).kind).toBe("unresolved");
    expect(plan(historical("2024-02-29T00:00:00Z")).kind).toBe("state-as-of");
    expect(plan("What held at 2026-02-31?").kind).toBe("unresolved");
  });
  it("rejects missing reference unsupported timezone and non UTC instants", () => {
    expect(plan(historical(FEB), { reference: undefined }).reason).toBe("invalid-reference");
    expect(plan(historical(FEB), { timezone: "America/New_York" }).reason).toBe("unsupported-timezone");
    expect(plan(historical("2026-02-15T00:00:00+01:00")).kind).toBe("unresolved");
    expect(plan(historical(FEB), { reference: "2026-02-31T00:00:00Z" }).reason).toBe("invalid-reference");
  });
  it("does not invent dates from vague relative language or ambiguous prose", () => {
    expect(plan("What held a couple of weeks ago?").kind).toBe("unresolved");
    expect(plan(`What did we believe at ${FEB} about the policy at ${JAN} or at ${N}?`).kind).toBe("unresolved");
    expect(plan(`What held at ${FEB} or ${JAN}?`).kind).toBe("unresolved");
    expect(plan("What happened before the launch?").kind).toBe("unresolved");
  });
  it("bounds query and anchor input before attempting parsing", () => {
    expect(plan("x".repeat(4097)).reason).toBe("query-too-long");
    expect(plan("What happened before the inspection?", { anchors: Array(17).fill(anchor) }).kind).toBe("unresolved");
  });
  it("records exact source spans and caller reference provenance", () => {
    const text = historical(FEB);
    const result = plan(text);
    expect(result.reference).toEqual({ instant: N, timezone: "UTC", source: "caller" });
    expect(result.spans).toEqual([{ start: 0, end: text.length, text }]);
    expect(result.source).toBe("deterministic");
  });
  it("preserves untimed observed and contested visibility labels", () => {
    const result = plan(historical(FEB));
    expect(result.unknownTime).toBe("retain");
    expect(evaluateTemporalVisibility(undefined, axes(result))).toMatchObject({ visible: true, coverage: "untimed" });
    const observed = { ...F1, coverage: "observed", openDecisionId: "synthetic:dispute" } as Envelope;
    expect(evaluateTemporalVisibility(observed, axes(result))).toMatchObject({ visible: true, coverage: "observed", contested: true });
  });
  it("does not change caller admission scopes ranking or budgets", () => {
    const query = Object.freeze({ text: historical(FEB), scopes: ["workspace"], workspaceId: "fixture",
      limit: 8, retrieval: { strategy: "temporal", entityWeight: 9 } });
    const result = plan(query.text);
    const admitted = [{ id: "U", allowed: true }, { id: "denied-scope", allowed: false },
      { id: "expired", allowed: false }, { id: "quarantined", allowed: false }].filter(item => item.allowed);
    expect(admitted.map(item => item.id)).toEqual(["U"]);
    expect(result.unknownTime).toBe("retain");
    expect(result).not.toHaveProperty("scopes");
    expect(result).not.toHaveProperty("retrieval");
    expect(result).not.toHaveProperty("limit");
    expect(query.limit).toBe(8);
  });
  it("round trips plan diagnostics through JSON without losing axes or uncertainty", () => {
    const state = plan(historical(FEB));
    const event = plan("What happened before the inspection?", { anchors: [anchor] });
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    expect(JSON.parse(JSON.stringify(event))).toEqual(event);
  });
  it("does not mutate frozen options anchors or intervals", () => {
    const interval = Object.freeze({ ...E });
    const frozenAnchor = Object.freeze({ ...anchor, interval });
    const options = Object.freeze({ ...defaults, anchors: Object.freeze([frozenAnchor]) });
    const result = api().planTemporalQuery("What happened before the inspection?", options);
    expect(result).toMatchObject({ kind: "event-range", bound: E });
    expect(options.anchors[0]?.interval).toEqual(E);
  });
  it("fails closed when a belief subject hides a second world time clause", () => {
    const result = plan(`What did we believe at ${FEB} about the policy at ${JAN} back then?`);
    expect(result.kind).toBe("unresolved");
    expect(result).not.toHaveProperty("asOf");
  });
  it("fails closed on nested occurrence clauses instead of using the subordinate bound", () => {
    const result = plan("Did the inspection occur before the launch that did occur after 2026-02-05T00:00:00Z?");
    expect(result.kind).toBe("unresolved");
    expect(result).not.toHaveProperty("bound");
  });
  it("accepts coarse anchors whose midnight boundaries carry zero milliseconds", () => {
    const interval = { ...E, start: "2026-02-10T00:00:00.000Z", end: "2026-02-21T00:00:00.000Z" };
    const result = plan("What happened before the inspection?", { anchors: [{ ...anchor, interval }] });
    expect(result).toMatchObject({ kind: "event-range", anchorSourceId: "synthetic:E", bound: interval });
  });
});
