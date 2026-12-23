import { describe, expect, it } from "vitest";
import { EchoModelProvider, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import {
  parseRoster,
  formatRoster,
  rosterFromRecall,
  rosterFromRecallDetailed,
  deriveTaskRoster,
  rosterMarkerFor,
  splitRosterFromInsight,
  roleOfMemberLabel,
  evolveRosterFromOutcomes,
  taskSimilarity,
  originGoalOfInsight,
  DEFAULT_SOCIETY_ROSTER,
  SOCIETY_ROSTER_MARKER,
  SOCIETY_VERIFIED_ROSTER_MARKER,
} from "./roster.js";
import { EMPTY_BRAIN_RECALL, type BrainRecall } from "./brain.js";

/** A provider that returns a fixed reply (to drive deriveTaskRoster deterministically). */
class FixedProvider implements ModelProvider {
  readonly id = "fixed";
  readonly supports = ["text"] as const;
  constructor(private readonly reply: string) {}
  async generate(): Promise<{ content: string }> { return { content: this.reply }; }
  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: this.reply } };
  }
}

describe("parseRoster (pure)", () => {
  it("cleans a comma list into distinct hyphenated role tokens", () => {
    expect(parseRoster("researcher, data analyst, brief-writer")).toEqual(["researcher", "data-analyst", "brief-writer"]);
  });

  it("strips list bullets / numbering and stray punctuation", () => {
    expect(parseRoster("1. Researcher\n2. Data Analyst\n- Critic.")).toEqual(["researcher", "data-analyst", "critic"]);
  });

  it("dedupes and keeps every role, however many the task named", () => {
    const many = parseRoster("a, b, c, d, e, f, g, h, a, b");
    expect(many).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
    expect(parseRoster(Array.from({ length: 60 }, (_, index) => `area-${index + 1}`).join(", "))).toHaveLength(60);
    expect(new Set(many).size).toBe(many.length); // all distinct
  });

  it("drops empties and absurdly long tokens", () => {
    expect(parseRoster(", ,  ,")).toEqual([]);
    expect(parseRoster("x".repeat(60))).toEqual([]);
  });
});

describe("formatRoster ↔ parseRoster round-trip", () => {
  it("a formatted roster parses back to the same tokens", () => {
    const roster = ["researcher", "data-analyst", "brief-writer"];
    expect(parseRoster(formatRoster(roster))).toEqual(roster);
  });
});

describe("rosterFromRecall (pure)", () => {
  const recallWith = (insights: readonly string[]): BrainRecall => ({ ...EMPTY_BRAIN_RECALL, insights });

  it("extracts the first roster carried by a recalled insight", () => {
    const insight = `prior answer${SOCIETY_ROSTER_MARKER}researcher,data-analyst,brief-writer`;
    expect(rosterFromRecall(recallWith([insight]))).toEqual(["researcher", "data-analyst", "brief-writer"]);
  });

  it("returns [] when no insight carries a roster", () => {
    expect(rosterFromRecall(recallWith(["a plain insight", "another"]))).toEqual([]);
    expect(rosterFromRecall(EMPTY_BRAIN_RECALL)).toEqual([]);
  });

  it("ignores a roster with fewer than MIN_ROSTER roles", () => {
    expect(rosterFromRecall(recallWith([`x${SOCIETY_ROSTER_MARKER}solo`]))).toEqual([]);
  });
});

describe("L3 quality ratchet — recall PREFERS an execution-verified roster over a soft one", () => {
  const recallWith = (insights: readonly string[]): BrainRecall => ({ ...EMPTY_BRAIN_RECALL, insights });

  it("rosterMarkerFor / splitRosterFromInsight round-trip both verdicts", () => {
    expect(rosterMarkerFor(true)).toBe(SOCIETY_VERIFIED_ROSTER_MARKER);
    expect(rosterMarkerFor(false)).toBe(SOCIETY_ROSTER_MARKER);
    expect(splitRosterFromInsight(`base${SOCIETY_VERIFIED_ROSTER_MARKER}a,b`)).toEqual({ base: "base", roster: "a,b", verified: true });
    expect(splitRosterFromInsight(`base${SOCIETY_ROSTER_MARKER}a,b`)).toEqual({ base: "base", roster: "a,b", verified: false });
    expect(splitRosterFromInsight("no marker here")).toEqual({ base: "no marker here", verified: false });
  });

  it("returns the verified roster even when a soft one was recalled first", () => {
    const soft = `soft turn${SOCIETY_ROSTER_MARKER}alpha-soft,beta-soft`;
    const verified = `good turn${SOCIETY_VERIFIED_ROSTER_MARKER}gamma-verified,delta-verified`;
    // soft appears first in the list — the ratchet must still pick the verified one
    expect(rosterFromRecall(recallWith([soft, verified]))).toEqual(["gamma-verified", "delta-verified"]);
  });

  it("falls back to the soft roster when no verified roster was recalled", () => {
    const soft = `soft turn${SOCIETY_ROSTER_MARKER}alpha-soft,beta-soft`;
    expect(rosterFromRecall(recallWith([soft]))).toEqual(["alpha-soft", "beta-soft"]);
  });

  it("rosterFromRecallDetailed reports whether the chosen roster was execution-verified (for L4 explore/exploit)", () => {
    const soft = `t${SOCIETY_ROSTER_MARKER}alpha,beta`;
    const verified = `t${SOCIETY_VERIFIED_ROSTER_MARKER}gamma,delta`;
    expect(rosterFromRecallDetailed(recallWith([soft, verified]))).toEqual({ roster: ["gamma", "delta"], verified: true });
    expect(rosterFromRecallDetailed(recallWith([soft]))).toEqual({ roster: ["alpha", "beta"], verified: false });
    expect(rosterFromRecallDetailed(recallWith(["no roster here"]))).toEqual({ roster: [], verified: false });
  });
});

describe("L3 per-member evolution — prune roles whose members wholly failed", () => {
  it("roleOfMemberLabel maps the engine's candidate-id convention back to the role", () => {
    expect(roleOfMemberLabel("agent-2-data-analyst")).toBe("data-analyst");
    expect(roleOfMemberLabel("agent-0-researcher")).toBe("researcher");
    expect(roleOfMemberLabel("agent")).toBeUndefined(); // the unmapped fallback memberId
    expect(roleOfMemberLabel("weird-label")).toBeUndefined();
  });

  it("prunes a wholly-failed role but keeps the succeeded ones", () => {
    const roster = ["researcher", "data-analyst", "brief-writer"];
    const out = evolveRosterFromOutcomes(roster, new Set(["researcher", "brief-writer"]), new Set(["data-analyst"]));
    expect(out).toEqual(["researcher", "brief-writer"]);
  });

  it("never prunes below MIN_ROSTER, and never on a no-positive-signal run", () => {
    const roster = ["researcher", "data-analyst"];
    // pruning data-analyst would leave 1 (< MIN_ROSTER) → keep unchanged
    expect(evolveRosterFromOutcomes(roster, new Set(["researcher"]), new Set(["data-analyst"]))).toEqual(roster);
    // no role succeeded → don't prune on noise → unchanged
    expect(evolveRosterFromOutcomes(roster, new Set(), new Set(["researcher", "data-analyst"]))).toEqual(roster);
  });

  it("a role that succeeded anywhere is not pruned even if it also failed elsewhere", () => {
    const roster = ["researcher", "data-analyst", "brief-writer"];
    // data-analyst is in BOTH sets → caller resolves it as succeeded; here we pass it only as succeeded
    const out = evolveRosterFromOutcomes(roster, new Set(["data-analyst", "researcher"]), new Set(["brief-writer"]));
    expect(out).toEqual(["researcher", "data-analyst"]);
  });
});

describe("similarity gate — a recalled roster only seeds when its origin task is similar", () => {
  const recallWith = (insights: readonly string[]): BrainRecall => ({ ...EMPTY_BRAIN_RECALL, insights });

  it("taskSimilarity scores token overlap, ignoring stopwords", () => {
    expect(taskSimilarity("design a data pipeline", "design the data pipeline now")).toBeGreaterThan(0.9);
    expect(taskSimilarity("summarize a report", "design a data pipeline")).toBe(0);
    expect(taskSimilarity("", "anything")).toBe(0);
  });

  it("originGoalOfInsight extracts the distilled origin task, else falls back to the whole base", () => {
    expect(originGoalOfInsight('For a request like "cache my API", a prior society produced: ...')).toBe("cache my API");
    expect(originGoalOfInsight("a bare insight with no origin")).toBe("a bare insight with no origin");
  });

  it("gates OUT a roster whose origin task is unrelated, but keeps a related one", () => {
    const related = `For a request like "design a data pipeline"${SOCIETY_ROSTER_MARKER}etl-builder,qa-checker`;
    const unrelated = `For a request like "write a poem about the sea"${SOCIETY_ROSTER_MARKER}poet,editor`;
    // current task is about a data pipeline → the poem roster is gated out, the pipeline roster seeds
    expect(rosterFromRecall(recallWith([unrelated, related]), "build a data pipeline for analytics")).toEqual(["etl-builder", "qa-checker"]);
    // a task unrelated to BOTH → nothing seeds
    expect(rosterFromRecall(recallWith([unrelated, related]), "book a flight to Berlin")).toEqual([]);
    // no taskText → gate skipped → first roster returned (pure-helper use)
    expect(rosterFromRecall(recallWith([unrelated, related]))).toEqual(["poet", "editor"]);
  });
});

describe("deriveTaskRoster (the variation source — one model call, fail-soft)", () => {
  it("parses a well-formed model reply into a task-specific roster", async () => {
    const roster = await deriveTaskRoster(new FixedProvider("researcher, data-analyst, brief-writer"), "market brief");
    expect(roster).toEqual(["researcher", "data-analyst", "brief-writer"]);
  });

  it("falls back to the DEFAULT roster on an unusable reply (no parseable roles)", async () => {
    // EchoModelProvider echoes the prompt → one long comma-free blob → parses to too few roles → default.
    const roster = await deriveTaskRoster(new EchoModelProvider(), "summarize the repo");
    expect(roster).toEqual([...DEFAULT_SOCIETY_ROSTER]);
  });
});
