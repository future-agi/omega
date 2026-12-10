// The keyless subset runs with no credential and no network, makes no model call, and writes one
// report per benchmark and arm: each with a reconciled denominator and a named grader, and no total.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./keyless-subset.ts";

interface Report {
  benchmarkId: string;
  grader: { kind: string; name: string };
  denominator: { scored: number; available: number; exclusions: Array<{ count: number }> };
  metrics: Array<{ name: string; n: number }>;
}

test("the held-out, format and live-source lanes run keyless", async () => {
  const { status, stdout, stderr, report } = await main();
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Live model calls: 0 \(failures 0\)/);
  assert.equal(report.harnessVersion, "1.0.0");
  assert.deepEqual(Object.keys(report).sort(), ["harnessVersion", "reports", "runId"], "no total field");
  const reports = report.reports as Report[];
  assert.deepEqual([...new Set(reports.map((entry) => entry.benchmarkId))], ["omega-mem-holdout", "omega-mem-format", "omega-mem-livesource"]);
  for (const entry of reports) {
    const { scored, available, exclusions } = entry.denominator;
    assert.equal(available - scored, exclusions.reduce((sum, row) => sum + row.count, 0));
    assert.equal(entry.grader.kind, "labelled-substitute");
    assert.ok(entry.metrics.every((metric) => metric.n > 0));
  }
});
