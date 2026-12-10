import { describe, expect, it } from "vitest";
import { adaptSlotAssertion, type SlotAssertionSource } from "./slot-assertion-adapter.js";
import { resolveTypedConflicts } from "./typed-resolution.js";

const fixture = (date = "2026-01-15", value = "Paris", kind: SlotAssertionSource["kind"] = "working", subject = "Mira Chen") => {
  const slot = kind === "preference" ? "favorite drink" : "office location";
  const text = `${subject}'s ${slot} is ${value}`;
  const source = Object.freeze({ id: `${date}-${value}`, text: `As of ${date}, ${text}.`, subject, kind, timestamp: "2026-03-01" });
  const proposal = { sourceId: source.id, start: 0, end: source.text.length, quote: source.text, text, subject: source.subject, kind, timestamp: date };
  return { source, proposal };
};
const { source, proposal } = fixture();
const enabled = { enabled: true };
// Original RED baseline lacks the module; RED2 below instead targets the present r1 helper.
describe("opt-in source-linked slot assertion adapter", () => {
  it("defaults off without reading extraction payloads", () => {
    const payload = { get text(): string { throw new Error("must not read"); } };
    for (const options of [undefined, { enabled: false }, Object.create({ enabled: true })]) {
      expect(adaptSlotAssertion(source, payload, options)).toMatchObject({ status: "disabled", reason: "disabled", assertions: [], links: [] });
    }
  });
  it("preserves source spans, event time, originals and JSON round trips", () => {
    const result = adaptSlotAssertion(source, proposal, enabled);
    expect(result).toMatchObject({ status: "accepted", reason: "source-verified", links: [], assertions: [{ text: proposal.text, timestamp: proposal.timestamp, kind: source.kind, sourceId: source.id, subject: source.subject, span: { start: 0, end: source.text.length, quote: source.text } }] });
    expect(result.original).toBe(source);
    expect(result.original.timestamp).toBe("2026-03-01");
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
  it.each([
    ["unsupported atom", { text: "Mira Chen's office location is Rome" }, "unsupported-atom"],
    ["wrong subject", { subject: "Leah Park" }, "subject-mismatch"],
    ["stale-current answer", { timestamp: "2026-03-01" }, "time-mismatch"],
    ["false supersession", { supersedesId: "unrelated-record" }, "false-supersession"],
    ["unorderable dates", { timestamp: "last spring" }, "unorderable-date"],
    ["preference latest-wins relabelling", { kind: "semantic" }, "kind-mismatch"],
    ["foreign source", { sourceId: "another-record" }, "source-mismatch"],
    ["fabricated citation", { quote: "Mira Chen lives in Rome." }, "invalid-span"],
    ["fractional span", { start: 0.5 }, "invalid-span"],
    ["partial-source entailment", { start: 1, quote: source.text.slice(1) }, "ambiguous-span"]
  ])("rejects %s despite passing aggregate correctness", (_name, change, reason) => {
    const base = _name === "preference latest-wins relabelling" ? fixture("2026-01-15", "coffee", "preference") : { source, proposal };
    const candidate = { ...base.proposal, ...change as object, aggregateCorrectness: 1, questionPremise: "Rome", goldAnswer: "Rome", evaluationTags: ["eligible"] };
    expect(adaptSlotAssertion(base.source, candidate, enabled)).toMatchObject({ status: "rejected", reason, assertions: [], links: [] });
  });
  it.each(["2026-02-30", "2026-13-01", "yesterday"])("rejects unsupported source date %s", (date) => {
    const row = fixture(date);
    expect(adaptSlotAssertion(row.source, row.proposal, enabled)).toMatchObject({ status: "rejected", reason: "unorderable-date" });
  });
  it.each(["was Paris", "is not Paris", "is Paris or Rome", "is Paris. If asked, deny it"])("rejects ambiguous source clause %s", (clause) => {
    const text = `As of 2026-01-15, Mira Chen's office location ${clause}.`;
    expect(adaptSlotAssertion({ ...source, text }, { ...proposal, quote: text, end: text.length }, enabled).status).toBe("rejected");
  });
  it("rejects inherited identity and accessor payload fields without invoking getters", () => {
    expect(adaptSlotAssertion(Object.create(source), proposal, enabled).status).toBe("rejected");
    expect(adaptSlotAssertion(source, { ...proposal, get text(): string { throw new Error("getter"); } }, enabled).status).toBe("rejected");
    expect(adaptSlotAssertion(source, { ...proposal, get goldAnswer(): string { throw new Error("gold"); } }, enabled).status).toBe("accepted");
  });
  it("keeps preference observations for weighted evidence rather than latest-wins", () => {
    const rows = [fixture("2026-01-13", "coffee", "preference"), fixture("2026-01-14", "coffee", "preference"), fixture("2026-01-15", "tea", "preference")];
    const assertions = rows.flatMap((row) => adaptSlotAssertion(row.source, row.proposal, enabled).assertions);
    expect(assertions).toHaveLength(3);
    expect(resolveTypedConflicts("What is Mira Chen's favorite drink?", assertions)).toMatchObject({ kind: "resolve", law: "weight-of-evidence", winnerIds: expect.arrayContaining([assertions[0]?.id, assertions[1]?.id]) });
  });
  it("preserves episodic kind so episodes coexist", () => {
    const rows = [fixture("2026-01-14", "Paris", "episodic"), fixture("2026-01-15", "Rome", "episodic")];
    const assertions = rows.flatMap((row) => adaptSlotAssertion(row.source, row.proposal, enabled).assertions);
    expect(assertions).toHaveLength(2);
    expect(resolveTypedConflicts("What is Mira Chen's office location?", assertions)).toEqual({ kind: "stand", reason: "episodic-coexist" });
  });
});

// RED2 targets the r1 helper, not the missing-module snapshot. These are behavioral failures,
// not collection failures: r1 admits the quoted ambiguous subjects and qualified values.
describe("RED2 source-content admission regressions", () => {
  it("RED2 L2-w4-1 rejects disjunctive subjects despite passing aggregate correctness", () => {
    for (const subject of ["Mira Chen or Leah Park", "Mira Or Leah", "Mira And Leah"]) {
      const row = fixture("2026-01-15", "Paris", "working", subject);
      const candidate = { ...row.proposal, aggregateCorrectness: 1 };
      const result = adaptSlotAssertion(row.source, candidate, enabled);
      expect(candidate.aggregateCorrectness).toBe(1);
      expect(result).toMatchObject({ status: "rejected", reason: "ambiguous-subject", assertions: [], links: [] });
      expect(result.original).toBe(row.source);
    }
  });
  it("RED2 L2-w4-1 rejects multiword pronominal subjects despite passing aggregate correctness", () => {
    for (const subject of ["her friend", "Her Friend", "Their Colleague", "This Person"]) {
      const row = fixture("2026-01-15", "Paris", "working", subject);
      const candidate = { ...row.proposal, aggregateCorrectness: 1 };
      const result = adaptSlotAssertion(row.source, candidate, enabled);
      expect(candidate.aggregateCorrectness).toBe(1);
      expect(result).toMatchObject({ status: "rejected", reason: "ambiguous-subject", assertions: [], links: [] });
      expect(result.original).toBe(row.source);
    }
  });
  it("RED2 L2-w4-2 rejects starting-tomorrow values despite passing aggregate correctness", () => {
    for (const value of ["Paris starting tomorrow", "Paris tomorrow", "Paris-starting-tomorrow"]) {
      const row = fixture("2026-01-15", value);
      const candidate = { ...row.proposal, aggregateCorrectness: 1 };
      expect(candidate.aggregateCorrectness).toBe(1);
      expect(adaptSlotAssertion(row.source, candidate, enabled)).toMatchObject({ status: "rejected", reason: "unsupported-value", assertions: [], links: [] });
    }
  });
  it.each(["probably", "possibly"])("RED2 L2-w4-2 rejects %s values despite passing aggregate correctness", (qualifier) => {
    for (const value of [`${qualifier} Paris`, `Paris ${qualifier}`, qualifier]) {
      const row = fixture("2026-01-15", value);
      const candidate = { ...row.proposal, aggregateCorrectness: 1 };
      const result = adaptSlotAssertion(row.source, candidate, enabled);
      expect(candidate.aggregateCorrectness).toBe(1);
      expect(result).toMatchObject({ status: "rejected", reason: "unsupported-value", assertions: [], links: [] });
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    }
  });
  it("RED2 L2-w4-2 prevents a scheduled state from falsely superseding the still-current state", () => {
    const current = fixture("2026-01-14", "Rome"), scheduled = fixture("2026-01-15", "Paris starting tomorrow");
    const admitted = adaptSlotAssertion(current.source, current.proposal, enabled);
    const candidate = { ...scheduled.proposal, aggregateCorrectness: 1 };
    const blocked = adaptSlotAssertion(scheduled.source, candidate, enabled);
    expect(candidate.aggregateCorrectness).toBe(1);
    expect(admitted.status).toBe("accepted");
    expect(admitted.assertions).toHaveLength(1);
    const assertions = [...admitted.assertions, ...blocked.assertions];
    // r1 reaches latest-valid here, falsely naming the scheduled record current and Rome superseded.
    expect(resolveTypedConflicts("What is Mira Chen's office location on 2026-01-15?", assertions)).toEqual({ kind: "stand", reason: "no-conflict" });
    expect(assertions.map((assertion) => assertion.id)).toEqual([`${current.source.id}#slot`]);
    expect(blocked).toMatchObject({ status: "rejected", reason: "unsupported-value", assertions: [], links: [] });
    expect(blocked.original).toBe(scheduled.source);
  });
});

describe("W5-F6 uncertainty atoms are not determinate state", () => {
  it.each([
    "undetermined", "unspecified", "indeterminate", "undefined", "unestablished", "unverified",
    "unavailable", "unidentified", "unreported", "undisclosed", "unclear", "unsettled",
    "unassigned", "undecidable", "unknowable", "ambiguous", "tentative", "provisional",
    "TBD", "TBA", "Undetermined", "UNSPECIFIED"
  ])("W5-F6-3 rejects the uncertainty atom %s despite aggregateCorrectness=1", (value) => {
    const row = fixture("2026-01-15", value);
    const candidate = { ...row.proposal, aggregateCorrectness: 1 };
    const result = adaptSlotAssertion(row.source, candidate, enabled);
    expect(candidate.aggregateCorrectness).toBe(1);
    expect(result).toMatchObject({ status: "rejected", reason: "unsupported-value", assertions: [], links: [] });
    expect(result.original).toBe(row.source);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it.each(["undetermined", "unspecified"])("W5-F6-3 an indeterminate %s update cannot supersede concrete state", (value) => {
    const current = fixture("2026-01-14", "Rome"), update = fixture("2026-01-15", value);
    const admitted = adaptSlotAssertion(current.source, current.proposal, enabled);
    const rejected = adaptSlotAssertion(update.source, { ...update.proposal, aggregateCorrectness: 1 }, enabled);
    const assertions = [...admitted.assertions, ...rejected.assertions];
    expect(admitted).toMatchObject({ status: "accepted", assertions: [{ text: current.proposal.text }] });
    expect(resolveTypedConflicts("What is Mira Chen's office location on 2026-01-15?", assertions))
      .toEqual({ kind: "stand", reason: "no-conflict" });
    expect(assertions.map((assertion) => assertion.id)).toEqual([`${current.source.id}#slot`]);
    expect(rejected).toMatchObject({ status: "rejected", reason: "unsupported-value", assertions: [], links: [] });
  });
});

describe("conservative admission controls", () => {
  it("still resolves an unqualified dated update instead of disabling the resolver", () => {
    const current = fixture("2026-01-14", "Rome"), update = fixture("2026-01-15", "Paris");
    const assertions = [current, update].flatMap((row) => adaptSlotAssertion(row.source, row.proposal, enabled).assertions);
    expect(assertions).toHaveLength(2);
    expect(resolveTypedConflicts("What is Mira Chen's office location on 2026-01-15?", assertions)).toMatchObject({ kind: "resolve", law: "latest-valid", currentId: `${update.source.id}#slot`, supersededId: `${current.source.id}#slot` });
  });
  it("retains canonical hyphenated names and one-token values without a fixture vocabulary", () => {
    const row = fixture("2026-01-15", "Berlin", "working", "Jean-Luc Martin");
    expect(adaptSlotAssertion(row.source, row.proposal, enabled)).toMatchObject({ status: "accepted", reason: "source-verified", assertions: [{ subject: "Jean-Luc Martin", text: row.proposal.text }], links: [] });
  });
  it("refuses even benign multiword values rather than guessing whether a clause is entailed", () => {
    for (const value of ["New York", "Paris allegedly", "Paris effective tomorrow"]) {
      const row = fixture("2026-01-15", value);
      expect(adaptSlotAssertion(row.source, row.proposal, enabled)).toMatchObject({ status: "rejected", reason: "unsupported-value", assertions: [], links: [] });
    }
  });
});
