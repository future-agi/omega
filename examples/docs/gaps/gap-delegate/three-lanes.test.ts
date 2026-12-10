// "Three lanes, one repo", keyless: the workers are a scripted coding CLI, and everything else is
// real: git worktrees, the mailbox, the worker runtime, patch capture, the scope check, the review,
// merge-back into the repository and the release gate.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createShop, git } from "./shop.ts";
import { main, mergeLane, openLanes, planLanes, reviewLane, runLane } from "./three-lanes.ts";

for (const refusedBy of ["review", "scope"] as const) {
  test(`mergeLane refuses ${refusedBy} before canonical writes even when the suite passes (H614-DHB-02)`, async () => {
    const shop = createShop();
    const { plan, leases } = planLanes();
    const lease = leases[0]!; // discount passes the full suite, so verification cannot hide a missing guard
    const mailbox = await openLanes(shop, plan, [lease]);
    const lane = await reviewLane(await runLane(shop, mailbox, plan.sessionId, lease));
    assert.equal(lane.review.status, "approved");
    assert.equal(lane.scope.status, "passed");
    const before = readFileSync(join(shop.repo, "src/price.js"), "utf8");
    const refused = refusedBy === "review"
      ? { ...lane, review: { ...lane.review, status: "rejected" as const } }
      : { ...lane, scope: { ...lane.scope, status: "blocked" as const } };
    await assert.rejects(mergeLane(shop, refused));
    assert.equal(readFileSync(join(shop.repo, "src/price.js"), "utf8"), before);
    assert.equal(git(shop.repo, "status", "--porcelain"), "");
    assert.equal(existsSync(join(shop.root, "merge")), false, "no merge-back environment or promotion");
  });
}

export const EXPECTED = [
  "plan shop-sprint: 3 lanes from agent:lead",
  "lease discount: src/price.js, test/price.js",
  "lease currency: src/format.js, test/format.js",
  "refused hotfix: overlaps lease-discount (src/price.js <> src), lease-currency (src/format.js <> src)",
  "discount: worker succeeded, eval passed, patch 2 files +3 -1",
  "  src/price.js sha256:b67cb797354e",
  "  test/price.js sha256:8b7e89501af0",
  "  scope passed; review approved",
  "currency: worker succeeded, eval passed, patch 2 files +2 -2",
  "  src/format.js sha256:885b2bc9d7ef",
  "  test/format.js sha256:8bdf2dd12666",
  "  scope passed; review approved",
  'verify command: allowed (matched allow rule "*check.js")',
  "merge-back discount: merged",
  "  merge receipt: merged",
  "  on main vs reviewed patch: identical",
  "merge-back currency: refused (test/receipt.js failed)",
  "  merge receipt: blocked, follow-up currency-fix",
  "rest: ready",
  "gate discount: consolidated",
  "gate currency: reviewed",
  "leases: discount released, currency active"
];

test("two disjoint lanes run in parallel; the overlapping lane never starts; only a passing suite merges", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);

  // The refused lane got no lease, no worktree and no delivery.
  assert.deepEqual(result.leases.map((lease) => lease.branch), ["discount", "currency"]);
  assert.equal(existsSync(join(result.shop.root, "lanes", "hotfix")), false);
  const worktrees = git(result.shop.repo, "worktree", "list", "--porcelain");
  assert.match(worktrees, /branch refs\/heads\/discount/);
  assert.match(worktrees, /branch refs\/heads\/currency/);
  assert.doesNotMatch(worktrees, /hotfix/);

  // The two workers ran at the same time: each started before the other ended.
  const [a, b] = result.ran.map((lane) => lane.run);
  assert.ok(a !== undefined && b !== undefined);
  assert.ok(a.startedAt <= b.endedAt && b.startedAt <= a.endedAt, "the lanes overlapped");
  assert.deepEqual(a.events.map((event) => event.kind), ["progress", "result"]);

  // Each lane acknowledged its delivery with its patch as evidence.
  for (const lane of result.ran) {
    assert.equal(lane.patch.status, "captured");
    assert.equal(lane.patch.worktreeLeaseId, `lease-${lane.lease.branch}`);
  }

  // main has the discount change, committed, and not the currency change.
  const onMain = (path: string) => readFileSync(join(result.shop.repo, path), "utf8");
  assert.match(onMain("src/price.js"), /Math\.round\(sum \* 0\.9\)/);
  assert.doesNotMatch(onMain("src/format.js"), /\$\$\{/);
  assert.match(git(result.shop.repo, "log", "--format=%s", "-1"), /Merge discount/);
  assert.equal(git(result.shop.repo, "status", "--porcelain"), "");

  // The currency lane passed its own check; only the whole suite caught the break.
  const currency = result.reviewed[1]!;
  assert.equal(currency.review.commands[0]?.status, "passed");
  assert.deepEqual(result.merged.map((lane) => lane.lease.branch), ["discount"]);

  // The gates record the path each patch took.
  const [discountGate, currencyGate] = result.gates;
  assert.deepEqual(discountGate?.history.map((step) => step.to), ["reviewed", "merged", "consolidated"]);
  assert.deepEqual(currencyGate?.history.map((step) => step.to), ["reviewed"]);
  assert.equal(discountGate?.history[1]?.receiptRef, "merge-discount");
});
