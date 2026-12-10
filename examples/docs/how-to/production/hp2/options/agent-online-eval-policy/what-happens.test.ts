// Tests what each AgentOnlineEvalPolicy field does, as the "What happens" block on "Run online evals"
// prints it, and the edges the page states: thresholds are clamped, failOnStale needs
// maxObservationAgeMs, an empty window explains itself, and eval observations keep their judges.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAgentReleaseOnlineEvalWindow } from "@omega/core";
import { NOW, main, observe } from "./what-happens.ts";

test("what happens under each policy", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "defaults",
    "  failed: 3/4 passed, pass rate 0.75, average score 0.88",
    "  coverage passed, pass_rate failed, average_score passed",
    "minPassRate: 0.7",
    "  passed: 3/4 passed, pass rate 0.75, average score 0.88",
    "  coverage passed, pass_rate passed, average_score passed",
    "minPassRate: 0.7, minAverageScore: 0.9",
    "  failed: 3/4 passed, pass rate 0.75, average score 0.88",
    "  coverage passed, pass_rate passed, average_score failed",
    "minPassRate: 0.7, minObservations: 5",
    "  failed: 3/4 passed, pass rate 0.75, average score 0.88",
    "  coverage failed, pass_rate passed, average_score passed",
    "maxObservationAgeMs: 1 hour, fresh and old",
    "  warning: 3/4 passed, 4 stale, pass rate 0.75, average score 0.88",
    "  coverage passed, pass_rate passed, average_score passed, freshness warning",
    "maxObservationAgeMs: 1 hour, old only",
    "  failed: 0/0 passed, 4 stale, pass rate 0.00, average score 0.00",
    "  coverage failed, pass_rate failed, average_score failed, freshness failed",
    "maxObservationAgeMs: 1 hour, old only, failOnStale: false",
    "  failed: 0/0 passed, 4 stale, pass rate 0.00, average score 0.00",
    "  coverage failed, pass_rate failed, average_score failed, freshness warning",
    "one unpinned observation added",
    "  passed: 3/4 passed, pass rate 0.75, average score 0.88",
    "  coverage passed, pass_rate passed, average_score passed",
    "includeUnpinnedAgentObservations: true",
    "  warning: 4/5 passed, pass rate 0.80, average score 0.90",
    "  coverage passed, pass_rate passed, average_score passed, release_pin warning",
    "requiredTags: [orders]",
    "  passed: 2/2 passed, pass rate 1.00, average score 1.00",
    "  coverage passed, pass_rate passed, average_score passed, required_tags passed",
    "requiredTags: [refunds]",
    "  failed: 0/0 passed, pass rate 0.00, average score 0.00",
    "  coverage failed, pass_rate failed, average_score failed, required_tags failed",
    "id and metadata",
    "  passed: 3/4 passed, pass rate 0.75, average score 0.88",
    "  coverage passed, pass_rate passed, average_score passed",
    "  policy staging-answers, metadata {\"owner\":\"support\"}"
  ]);
  assert.equal(log.mock.calls.length, lines.length);
});

test("observations from an eval result: one per case, pinned to the release, with each judge's verdict", async () => {
  const { release, fresh } = await observe();
  assert.deepEqual(fresh.map((o) => [o.caseId, o.source, o.releaseId, o.passed, o.score]), [
    ["a-100", "eval_run", release.id, true, 1],
    ["b-200", "eval_run", release.id, true, 1],
    ["card", "eval_run", release.id, true, 1],
    ["cancel", "eval_run", release.id, false, 0.5]
  ]);
  assert.deepEqual(fresh.map((o) => o.tags ?? []), [["orders"], ["orders"], ["billing"], []]);
  const judges = fresh[3]!.metadata?.judgeResults as { id: string; passed: boolean }[];
  assert.deepEqual(judges.map((judge) => [judge.id, judge.passed]), [["says-cancel", true], ["says-refund", false]]);
});

test("defaults, clamps, and settings that do nothing on their own", async () => {
  const { release, fresh } = await observe();
  const judge = (policy: Parameters<typeof evaluateAgentReleaseOnlineEvalWindow>[2], observations = fresh) =>
    evaluateAgentReleaseOnlineEvalWindow(release, observations, policy, { evaluatedAt: NOW });
  const threshold = (window: ReturnType<typeof judge>, kind: string) =>
    window.findings.find((finding) => finding.kind === kind)?.threshold;

  const defaults = judge({});
  assert.equal(defaults.policyId, "release-online-eval-policy");
  assert.deepEqual([threshold(defaults, "coverage"), threshold(defaults, "pass_rate"), threshold(defaults, "average_score")], [1, 0.95, 0.8]);
  assert.equal(defaults.metadata, undefined);

  // minObservations below 1 counts as 1, so an empty window still fails its coverage.
  const empty = judge({ minObservations: 0 }, []);
  assert.equal(threshold(empty, "coverage"), 1);
  assert.equal(empty.status, "failed");
  assert.equal(empty.summary, "No fresh release-pinned online eval observations were available.");

  // Rates are clamped to 0..1: a minimum pass rate of 1.5 asks for 1.
  assert.equal(threshold(judge({ minPassRate: 1.5 }), "pass_rate"), 1);

  // failOnStale without maxObservationAgeMs adds no freshness finding, and old observations count.
  const noAge = judge({ minPassRate: 0.7, failOnStale: false });
  assert.equal(noAge.findings.some((finding) => finding.kind === "freshness"), false);
  assert.equal(noAge.staleObservations, 0);

  // A failed window explains itself with every unmet threshold.
  assert.match(defaults.summary, /Unmet: pass rate 0\.75 below minimum 0\.95\.$/);
});
