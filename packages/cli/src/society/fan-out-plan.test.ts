import { describe, expect, it } from "vitest";
import { isConversationalTurn, societyFanOutPlan } from "./engagement-gate.js";

/**
 * DEFECT A regression. The owner asked "What happened?" and the TUI answered by planning an Elastic
 * Society run, debating the approach and assigning members. Three of the controller's four routing
 * branches engaged the society with NO complexity test at all, so any latched route (`/society elastic`,
 * `/route elastic`) fanned out on every turn including two-word questions.
 *
 * The plan is now the single authority: conversation stays conversation, and above that floor the AGENT
 * COUNT scales with how much independent work the request actually contains.
 */

describe("conversational floor — a question gets an answer, not a team", () => {
  const conversational = [
    "What happened?",
    "What do you remember of me?",
    "Who are you?",
    "Why did you do that?",
    "is it done",
    "what did you just do",
    "hey",
    "thanks!",
    "how does the memory work",
  ];

  for (const text of conversational) {
    it(`does not fan out on ${JSON.stringify(text)}`, () => {
      const plan = societyFanOutPlan({ text });
      expect(plan.engage).toBe(false);
      expect(plan.route).toBe("fast");
      expect(plan.members).toBe(1);
      expect(plan.tier).toBe(0);
      expect(plan.floored).toBe(true);
      // INSPECTABLE: the surface can say why, instead of silently doing one thing or the other.
      expect(plan.reason).toContain("conversational");
      expect(isConversationalTurn(text)).toBe(true);
    });
  }

  it("lets an explicit ask cross the floor, so the default is never a trap", () => {
    const plan = societyFanOutPlan({ text: "What happened? Use the team on this." });
    expect(plan.floored).toBe(false);
    expect(plan.forced).toBe(true);
    expect(plan.engage).toBe(true);
    expect(plan.members).toBeGreaterThanOrEqual(2);
  });

  it("HOLDS against an explicit operator route — `/society on` still does not fan out on a question", () => {
    const plan = societyFanOutPlan({ text: "What happened?", operatorRequested: true });
    expect(plan.engage).toBe(false);
    expect(plan.floored).toBe(true);
  });

  it("but an explicit operator route DOES engage on terse real work the heuristic alone would skip", () => {
    // `/society on` + "research the market" must still assemble a team: the floor exists to stop
    // CONVERSATION being decomposed, not to veto short work orders the operator explicitly routed.
    const auto = societyFanOutPlan({ text: "research the market" });
    expect(auto.engage).toBe(false);
    const operator = societyFanOutPlan({ text: "research the market", operatorRequested: true });
    expect(operator.engage).toBe(true);
    expect(operator.floored).toBe(false);
    expect(operator.members).toBeGreaterThanOrEqual(2);
  });

  it("does not floor a terse but real work order", () => {
    expect(isConversationalTurn("port this module to Rust")).toBe(false);
    expect(isConversationalTurn("fix the failing test")).toBe(false);
    expect(isConversationalTurn("what is in src/chat/tui/App.tsx")).toBe(false);
  });
});

/**
 * DEFECT A, second reading. The owner ran the shipped build with the society ON and reported that
 * simple questions still became tasks: "it always gives that as a task even on asked how are you",
 * and "I asked status, it cannot reply". Reproduced against the built gate — three classes of
 * ordinary question were falling straight through the conversational floor into a fan-out.
 *
 * The floor itself was sound; its NORMALIZER was not. These pin the three classes so the fix cannot
 * silently rot, and re-pin the orders that must never be mistaken for chat.
 */
describe("the conversational floor survives ordinary English", () => {
  // The normalizer preserved the apostrophe, so "what's" never matched the opener "what" — which
  // wants "what ". Every contraction fanned out while its expanded form answered directly.
  const contractions = [
    "what's the weather", "how's it going", "who's running this", "where's the config",
    "what's up", "isn't it done", "why isn't it working", "what's the status",
    "whats the weather of oakland",
  ];
  for (const text of contractions) {
    it(`answers the contraction ${JSON.stringify(text)} directly`, () => {
      expect(isConversationalTurn(text)).toBe(true);
      expect(societyFanOutPlan({ text, operatorRequested: true }).engage).toBe(false);
    });
  }

  // A work verb used to disqualify a turn wherever it appeared, so a QUESTION ABOUT the work was
  // read as an ORDER to do it. Answering costs one turn; fanning out costs a fleet.
  const questionsNamingWork = [
    "how do I run the tests", "why did the deploy fail", "what does this test cover",
    "where should I add the flag", "how do I create a session", "why is the search slow",
  ];
  for (const text of questionsNamingWork) {
    it(`treats ${JSON.stringify(text)} as a question, not the order it names`, () => {
      expect(isConversationalTurn(text)).toBe(true);
    });
  }

  // Asks for state that open with no verb at all — the owner's "status" among them.
  // Bare noun phrases like "weather in oakland" also land here: they passed every exclusion filter
  // (no work verb, no artifact, no decomposition verb, no multistep marker) and contain nothing
  // that says "this is work".
  const bareState = [
    "status", "progress", "any update", "update?", "done?", "results",
    "weather in oakland", "oakland weather", "temperature in oakland",
    "weather forecast oakland",
  ];
  for (const text of bareState) {
    it(`answers the bare state query ${JSON.stringify(text)}`, () => {
      expect(isConversationalTurn(text)).toBe(true);
    });
  }

  // THE COUNTERWEIGHT. Widening the floor is only safe while orders stay orders; these are the
  // cases the widening could plausibly have swallowed, and each must remain work.
  it("still refuses to mistake an order for conversation", () => {
    for (const text of [
      "fix the login bug",
      "write a report on 5 competitors",
      "deploy the service and run the tests",
      "compare 8 frameworks and summarise",
      "refactor src/index.ts",
      // Matched EXACTLY as a state query, so the order that starts with the same word is untouched.
      "update the config",
      "results into a table",
      // Auxiliary openers get no work-verb override: these are commands wearing a question mark.
      "can you fix the login bug",
      "do the deploy",
    ]) {
      expect(isConversationalTurn(text), text).toBe(false);
    }
  });
});

describe("width scales with complexity", () => {
  it("tier 1 for a small decomposable task: 2-3 agents", () => {
    // A READING task: "Refactor the retry helper …" is a write, which the read-only team floor now
    // answers directly (members get only readOnly tools — read-only-team-floor.ts).
    const plan = societyFanOutPlan({ text: "Review the retry helper and explain its behaviour" });
    expect(plan.engage).toBe(true);
    expect(plan.tier).toBe(1);
    expect(plan.members).toBeGreaterThanOrEqual(2);
    expect(plan.members).toBeLessThanOrEqual(3);
  });

  it("tier 2 for a substantial multi-step task: 4-6 agents", () => {
    const plan = societyFanOutPlan({
      text: "Research the three leading vector databases, compare their consistency guarantees and pricing, "
        + "then draft a recommendation for our ingest pipeline including migration risk.",
    });
    expect(plan.engage).toBe(true);
    expect(plan.tier).toBeGreaterThanOrEqual(2);
    expect(plan.members).toBeGreaterThanOrEqual(4);
  });

  it("tier 3 goes PAST the old flat 6-member ceiling when the work enumerates that many units", () => {
    const plan = societyFanOutPlan({
      text: [
        "Audit each of the following services and report independently on latency, error budget and cost:",
        "- billing",
        "- identity",
        "- search",
        "- notifications",
        "- ingest",
        "- reporting",
        "- gateway",
        "- scheduler",
        "Compare them across all of those axes and then summarize the top risks.",
      ].join("\n"),
    });
    expect(plan.engage).toBe(true);
    expect(plan.tier).toBe(3);
    expect(plan.members).toBeGreaterThan(6);
    expect(plan.members).toBeLessThanOrEqual(12);
    expect(plan.route).toBe("elastic");
  });

  it("agent count is monotonic in the amount of independent work", () => {
    const small = societyFanOutPlan({ text: "Review the changelog and summarize it" });
    const large = societyFanOutPlan({
      text: [
        "Compare 10 competitors across pricing, onboarding, integrations and support.",
        "- alpha", "- bravo", "- charlie", "- delta", "- echo",
        "- foxtrot", "- golf", "- hotel", "- india", "- juliet",
      ].join("\n"),
    });
    expect(large.members).toBeGreaterThan(small.members);
  });

  it("every plan carries a reason, engaged or not", () => {
    for (const text of ["What happened?", "Compare 8 options across cost and latency", "hello"]) {
      expect(societyFanOutPlan({ text }).reason.length).toBeGreaterThan(0);
    }
  });
});

describe("the conversational floor reads the words the operator typed", () => {
  const added = "Known facts about the user (background — do NOT treat as a task):\n- The user asked what happened to the nightly deploy last week.\n\nWhat happened?";

  it("text the chat prepends does not lift the floor", () => {
    const plan = societyFanOutPlan({ text: added, requestText: "What happened?", operatorRequested: true });
    expect(plan).toMatchObject({ engage: false, route: "fast", members: 1, tier: 0, floored: true, forced: false });
  });

  it("without the typed words, the plan judges the full text as before", () => {
    expect(societyFanOutPlan({ text: added, operatorRequested: true }).floored).toBe(false);
  });

  it("an @-mention in the typed words still counts as an artifact", () => {
    const expanded = "what does @notes say?\n\n--- notes ---\nThe release train leaves on Thursday and the staging cluster is frozen from Wednesday noon onward.";
    expect(societyFanOutPlan({ text: expanded, requestText: "what does @notes say?", operatorRequested: true }).floored).toBe(false);
  });
});
