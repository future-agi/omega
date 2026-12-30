import { describe, expect, it } from "vitest";
import { isConversationalTurn, societyEngagementDecision, societyFanOutPlan, societyRoutingDecision } from "./engagement-gate.js";

describe("societyEngagementDecision (L4 dual-process gate)", () => {
  const engage = (text: string, hasRecalledKnowledge?: boolean): boolean =>
    societyEngagementDecision({ text, ...(hasRecalledKnowledge !== undefined ? { hasRecalledKnowledge } : {}) }).engage;

  it("FAST-paths trivial turns", () => {
    expect(engage("hi")).toBe(false);
    expect(engage("thanks!")).toBe(false);
    expect(engage("what's the capital of France?")).toBe(false);
    expect(engage("what time is it")).toBe(false);
  });

  it("memory orders are not conversation (they name the governed memory tools)", () => {
    // "remember"/"recall"/"forget" are WORK_VERBS: flooring them would stamp the no-fan-out directive
    // on a real tool order (the EE port's REMEMBER stall proved the failure mode).
    expect(isConversationalTurn("remember the deploy key rotation")).toBe(false);
    expect(isConversationalTurn("recall the incident timeline")).toBe(false);
    expect(isConversationalTurn("forget the staging password")).toBe(false);
    // The stall input was uppercase and short. WORK_VERBS must match the head after lowercasing;
    // a floored REMEMBER never reaches the governed memory tool.
    const rememberOrder = "REMEMBER ALPHA-MEMORY-7F31 for tenant alpha.";
    expect(isConversationalTurn(rememberOrder)).toBe(false);
    expect(isConversationalTurn("FORGET the staging password")).toBe(false);
    expect(isConversationalTurn("RECALL the incident timeline")).toBe(false);
    expect(societyFanOutPlan({ text: rememberOrder }).floored).toBe(false);
    expect(societyFanOutPlan({ text: rememberOrder, operatorRequested: true }).floored).toBe(false);
    // …while a question ABOUT memory still floors.
    expect(isConversationalTurn("what do you remember about the incident")).toBe(true);
    expect(societyFanOutPlan({ text: "what do you remember about the incident" }).floored).toBe(true);
  });

  it("ENGAGES the society on a decomposable verb + non-trivial request", () => {
    expect(engage("design a data pipeline for our analytics stack")).toBe(true);
    expect(engage("research the competitive landscape for note-taking apps")).toBe(true);
    expect(engage("audit this module for security issues")).toBe(true);
  });

  it("ENGAGES on multi-step / weighing markers", () => {
    expect(engage("set up auth and then wire the session store")).toBe(true);
    expect(engage("compare Postgres vs DynamoDB for our use case")).toBe(true);
    expect(engage("what are the pros and cons here")).toBe(true);
  });

  it("ENGAGES on length / multiple sentences / multiple questions", () => {
    expect(engage("a".split("").join(" ") + " " + Array.from({ length: 31 }, (_, i) => `w${i}`).join(" "))).toBe(true);
    expect(engage("Do the thing. Then do the other thing. And a third.")).toBe(true);
    expect(engage("which db should I use? and how do I migrate?")).toBe(true);
  });

  it("keeps chatty short structure on the FAST path (structural word floor)", () => {
    // Two quick questions / three pleasantry fragments are conversation, not decomposable work.
    expect(engage("what's your name? what can you do?")).toBe(false);
    expect(engage("Hi there. Thanks so much. See you soon.")).toBe(false);
    // A substantive multi-part question clears the floor on structure alone (no decomposition verb).
    expect(engage("how should we shape the billing service? and which datastore fits the usage pattern best?")).toBe(true);
  });

  it("ESCALATES on NOVELTY only when known-novel + non-trivial (not on a short or familiar turn)", () => {
    // 14+ words, no decomposition verb / multi-step marker — so only the novelty rule can fire.
    const novel = "explain the unusual failure mode we saw in the overnight reconciliation batch job that ran yesterday";
    expect(engage(novel, false)).toBe(true); // no prior knowledge → explore
    expect(engage(novel, true)).toBe(false); // familiar → fast
    expect(engage(novel)).toBe(false); // novelty unknown → don't escalate on novelty alone
    expect(engage("remind me", false)).toBe(false); // too short to escalate on novelty
  });

  it("returns a human-readable reason for the HUD", () => {
    expect(societyEngagementDecision({ text: "design an onboarding flow end to end" }).reason).toMatch(/decomposable/);
    expect(societyEngagementDecision({ text: "hi" }).reason).toMatch(/fast path/);
  });

  it("classifies the route: fast for trivial, fixed for sequential design, elastic for parallelizable work", () => {
    expect(societyRoutingDecision({ text: "hi" })).toMatchObject({ engage: false, route: "fast" });
    expect(societyRoutingDecision({ text: "design an onboarding flow end to end" })).toMatchObject({ engage: true, route: "fixed" });
    expect(societyRoutingDecision({ text: "compare Postgres vs DynamoDB for our use case" })).toMatchObject({ engage: true, route: "elastic" });
    expect(societyRoutingDecision({ text: "research the competitive landscape for terminal coding agents" })).toMatchObject({ engage: true, route: "elastic" });
  });
});

describe("societyFanOutPlan — an addressed member (/talk <role>)", () => {
  it("lifts the conversational floor: a short question to an addressed member reaches the team", () => {
    const plain = societyFanOutPlan({ text: "what is a bloom filter, explain briefly", operatorRequested: true });
    expect(plain).toMatchObject({ engage: false, floored: true });
    const addressed = societyFanOutPlan({ text: "what is a bloom filter, explain briefly", operatorRequested: true, addressed: true });
    expect(addressed).toMatchObject({ engage: true, floored: false, route: "fixed" });
    expect(addressed.reason).toMatch(/you addressed a member/);
  });

  it("keeps the read-only team floor: addressing a member does not let it change files", () => {
    const plan = societyFanOutPlan({ text: "fix the login bug and run the tests", operatorRequested: true, addressed: true });
    expect(plan.engage).toBe(false);
    expect(plan.readOnlyFloored).toBe(true);
  });
});
