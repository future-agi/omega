/**
 * Conformance: the in-lane wait for a peer's review is a third of the review time left when
 * the round starts, at most 60 s and never under 5 s, and a round starts only when at least twice that wait is
 * left, so the owner always keeps time to revise; a lane that cannot start its first round for lack of time
 * reports it (reason `reviewTime`) instead of doing nothing. The same wait on a model peer, through runSociety,
 * is in society-peer-wait-model.test.ts.
 */
import { describe, expect, it } from "vitest";
import { runSocietyPeerReview, societyInLanePeerWaitMs, SOCIETY_PEER_WAIT_MAX_MS, SOCIETY_PEER_WAIT_MIN_MS } from "./society-peer-review.js";

describe("societyInLanePeerWaitMs: min(floor(left / 3), 60 s), never under 5 s", () => {
  it("is a third of the time left between the bounds", () => {
    expect([SOCIETY_PEER_WAIT_MIN_MS, SOCIETY_PEER_WAIT_MAX_MS]).toEqual([5_000, 60_000]);
    expect(societyInLanePeerWaitMs(0)).toBe(5_000);
    expect(societyInLanePeerWaitMs(15_000)).toBe(5_000);
    expect(societyInLanePeerWaitMs(15_005)).toBe(5_001);
    expect(societyInLanePeerWaitMs(118_000)).toBe(39_333);
    expect(societyInLanePeerWaitMs(178_000)).toBe(59_333);
    expect(societyInLanePeerWaitMs(180_000)).toBe(60_000);
    expect(societyInLanePeerWaitMs(30 * 60_000)).toBe(60_000);
  });
});

describe("runSocietyPeerReview leaves the owner time to revise", () => {
  /** One round with `left` ms of review time: the peer uses its whole wait, then the owner revises. */
  async function oneRound(left: number): Promise<{ readonly waits: number[]; readonly revisionWithin: number[]; readonly artifact: string }> {
    let now = 0;
    const waits: number[] = [];
    const revisionWithin: number[] = [];
    const artifact = await runSocietyPeerReview({
      draft: "draft",
      rounds: 1,
      peers: ["cy"],
      timeLeftMs: () => left - now,
      mayStartRound: () => true,
      ask: async (_peer, _round, _draft, waitMs) => { waits.push(waitMs); now += waitMs; return { kind: "replied", reply: "review" }; },
      revise: async (_draft, _review, withinMs) => { revisionWithin.push(withinMs); return "revised"; },
      yieldBetweenRounds: async () => undefined,
    });
    return { waits, revisionWithin, artifact };
  }

  it("at the bounds: after the longest wait at least as long again (5 s or more) is left to revise", async () => {
    for (const [left, wait] of [[10_000, 5_000], [15_000, 5_000], [30_000, 10_000], [180_000, 60_000], [600_000, 60_000]] as const) {
      const round = await oneRound(left);
      expect(round.waits).toEqual([wait]);
      expect(round.revisionWithin).toEqual([left - wait]);
      expect(round.revisionWithin[0]).toBeGreaterThanOrEqual(wait);
      expect(round.artifact).toBe("revised");
    }
  });

  it("starts no round with less than twice the shortest wait left; the draft stands", async () => {
    const round = await oneRound(9_999);
    expect(round.waits).toEqual([]);
    expect(round.revisionWithin).toEqual([]);
    expect(round.artifact).toBe("draft");
  });
});

describe("a lane that runs no round for lack of time says so (onNotRun, reason reviewTime)", () => {
  /** `rounds` rounds with `left` ms of review time; each peer uses its whole wait. Returns the artifact and the reports. */
  async function review(left: number, rounds: number): Promise<{ readonly artifact: string; readonly notRun: unknown[] }> {
    let now = 0;
    const notRun: unknown[] = [];
    const artifact = await runSocietyPeerReview({
      draft: "draft",
      rounds,
      peers: ["cy"],
      timeLeftMs: () => left - now,
      mayStartRound: () => true,
      ask: async (_peer, _round, _draft, waitMs) => { now += waitMs; return { kind: "replied", reply: "review" }; },
      revise: async () => "revised",
      yieldBetweenRounds: async () => undefined,
      onNotRun: (report) => notRun.push(report),
    });
    return { artifact, notRun };
  }

  it("reports once, with the time left and the 10 s a round needs, when the first round cannot start", async () => {
    expect(await review(9_999, 2)).toEqual({ artifact: "draft", notRun: [{ reason: "reviewTime", reviewTimeLeftMs: 9_999, minReviewTimeMs: 10_000 }] });
    expect(await review(0, 1)).toEqual({ artifact: "draft", notRun: [{ reason: "reviewTime", reviewTimeLeftMs: 0, minReviewTimeMs: 10_000 }] });
  });

  it("reports nothing when a round ran, even if a later round is cut for time", async () => {
    // 15 s: round 1 waits 5 s, round 2 waits 5 s with 10 s left, round 3 has 5 s left and does not start.
    expect(await review(15_000, 3)).toEqual({ artifact: "revised", notRun: [] });
    expect(await review(10_000, 1)).toEqual({ artifact: "revised", notRun: [] });
  });
});
