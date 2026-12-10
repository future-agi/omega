// The conversation's one filled button (calm rule 2): every state the verifier found two in, and the order of the rule.
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { activeDecision, storyPrimary, type StoryPrimaryInput } from "./primary.js";

const base: StoryPrimaryInput = { elsewhere: false, decision: undefined, last: undefined, anyRunning: false, canRetryLast: true, branch: false };
const ask = (id: string, createdAt: string, open = true, nodeId = "") => ({
  id, kind: "tool", nodeId, status: open ? "pending" : "resolved", resolution: open ? null : { decision: "approve" }, createdAt
}) as unknown as StudioInterrupt;

describe("storyPrimary", () => {
  it("gives a waiting decision the primary over an earlier turn's failure, and the composer after it", () => {
    // Turn 1 failed, turn 2 waits for you: Approve, never also Retry.
    expect(storyPrimary({ ...base, decision: "i2", last: { runId: "r2", status: "waiting" } })).toEqual({ kind: "decision", interruptId: "i2" });
    // Turn 2 done: the composer (Run), not turn 1's Retry.
    expect(storyPrimary({ ...base, last: { runId: "r2", status: "succeeded" } })).toEqual({ kind: "composer" });
  });

  it("gives the last turn's failure Retry, over a branch note; the branch note only when no card holds it", () => {
    expect(storyPrimary({ ...base, last: { runId: "v2", status: "failed" }, branch: true })).toEqual({ kind: "retry", runId: "v2" });
    expect(storyPrimary({ ...base, last: { runId: "v2", status: "succeeded" }, branch: true })).toEqual({ kind: "branch" });
  });

  it("gives Retry up when its dry run was refused or a turn runs, and nothing when another panel holds the primary", () => {
    expect(storyPrimary({ ...base, last: { runId: "r1", status: "failed" }, canRetryLast: false })).toEqual({ kind: "composer" });
    expect(storyPrimary({ ...base, last: { runId: "r1", status: "failed" }, anyRunning: true })).toEqual({ kind: "composer" });
    expect(storyPrimary({ ...base, elsewhere: true, decision: "i1" })).toEqual({ kind: "none" });
  });
});

describe("activeDecision", () => {
  it("shows one open decision for the whole conversation: the chosen one while open, else the first in reading order", () => {
    const turns = [[ask("a", "2026-10-17T10:00:02Z"), ask("done", "2026-10-17T10:00:01Z", false)], [ask("c", "2026-10-17T10:00:09Z"), ask("b", "2026-10-17T10:00:05Z")]];
    expect(activeDecision(turns, undefined)).toBe("a");
    expect(activeDecision(turns, "b")).toBe("b");
    expect(activeDecision(turns, "done")).toBe("a");
    expect(activeDecision([[ask("done", "2026-10-17T10:00:01Z", false)]], undefined)).toBeUndefined();
  });

  it("within a turn, shows the decision of the first waiting step row, whichever was asked a moment earlier (approval-pair)", () => {
    // Discount asked 3 ms before Refund, but the steps group lists Refund first: the card is Refund's, Discount is "Also waiting".
    const pair = [[ask("discount", "2026-10-17T10:00:02.003Z", true, "discount"), ask("refund", "2026-10-17T10:00:02.006Z", true, "refund")]];
    expect(activeDecision(pair, undefined)).toBe("discount");
    expect(activeDecision(pair, undefined, [["input", "refund", "discount"]])).toBe("refund");
    expect(activeDecision(pair, "discount", [["refund", "discount"]])).toBe("discount");
  });
});
