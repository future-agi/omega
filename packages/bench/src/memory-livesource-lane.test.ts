import { describe, expect, it } from "vitest";
import { openFixtureDatabase, runLiveSourceArm, runLiveSourceLane, startFixtureSite } from "./memory-livesource-lane.js";

describe("live-source lane: real SQLite and a real local HTTP site", () => {
  it("the fixture database and site really exist", async () => {
    const db = openFixtureDatabase();
    const n = (db.prepare("SELECT COUNT(*) AS n FROM vendors").get() as { n: number }).n;
    expect(n).toBeGreaterThan(0);
    const site = await startFixtureSite();
    try {
      expect((await fetch(`${site.origin}/robots.txt`)).status).toBe(200);
      expect((await fetch(`${site.origin}/definitely-not-there`)).status).toBe(404);
    } finally {
      await site.close();
    }
  });
  it("every lane x arm runs end to end with zero cross-tenant leaks; connectors keep at least as many facts as raw text", async () => {
    const survival: Record<string, number> = {};
    for (const lane of ["database", "web"] as const) {
      for (const arm of ["text", "fetch-text", "connector"] as const) {
        const out = await runLiveSourceArm(lane, arm, [1, 5, 10]);
        expect(out.leaks).toBe(0);
        expect(out.recordCount).toBeGreaterThan(0);
        expect(out.scores.length).toBeGreaterThan(0);
        survival[`${lane}/${arm}`] = out.scores.filter((s) => s.survives).length / out.scores.length;
      }
      expect(survival[`${lane}/connector`] as number).toBeGreaterThanOrEqual(survival[`${lane}/text`] as number);
    }
  }, 60_000);
  it("the full lane produces labelled reports", async () => {
    const reports = await runLiveSourceLane([5]);
    expect(reports.length).toBeGreaterThanOrEqual(3);
    for (const r of reports) expect(r.denominator.scored).toBeGreaterThan(0);
  }, 60_000);
});
