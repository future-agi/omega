// The Challenges of "Build a data analyst that charts a CSV": each solution runs keyless, and each
// test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { withReplay } from "@future-agi/omega-core/testing";
import { loadSales } from "../01-load-the-csv.ts";
import { chartRows, type ChartSpec } from "../03-draw-a-chart.ts";
import { chartFindings } from "../04-check-the-figures.ts";
import { REVENUE, SQL } from "../replies.ts";
import { main as chartFromRows, specFromRows } from "./01-chart-from-rows.ts";
import { main as shareTheChart } from "./02-share-the-chart.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-data-analyst-challenge-"));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("challenge 1: a chart built from the rows calls no model and passes the check", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = tempDir();
  const sales = loadSales(join(dir, "sales.sqlite"));
  const { result, requests } = await withReplay({ exchanges: [] }, () => chartFromRows(sales, join(dir, "charts")));
  assert.equal(requests.length, 0, "no model call");
  const spec = result.chart.spec as ChartSpec;
  const rows = chartRows(sales, SQL.monthly);
  assert.deepEqual(chartFindings(spec.charts[0]!, rows), []);
  assert.deepEqual(Object.fromEntries(spec.charts[0]!.series.map((s) => [s.name, s.points.map((p) => p.y)])), REVENUE);
  assert.equal((await result.store.export(result.chart.id, "svg")).mime, "image/svg+xml");
  const single = specFromRows({ title: "Totals", type: "bar", sql: "" }, [{ x: "North", y: 1 }]);
  assert.deepEqual(single.charts[0]!.series, [{ name: "Totals", points: [{ x: "North", y: 1 }] }]);
});

test("challenge 2: the receipt checks offline, and a changed figure breaks it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = tempDir();
  const { receipt, edited } = await shareTheChart(loadSales(join(dir, "sales.sqlite")), join(dir, "charts"));
  const printed = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(printed.slice(-2), [
    "as sent: ok=true",
    "South in March changed to 12500: ok=false, content_address_mismatch, verification_claim_mismatch"
  ]);
  assert.equal(edited.ok, false);
  assert.equal(JSON.parse(receipt).artifact.spec.charts[0].series[1].name, "South");
});
