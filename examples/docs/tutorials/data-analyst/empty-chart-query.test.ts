// A chart query that matches no rows must say so, not blame the column names (a live model that
// filtered on a year the table does not have renamed its columns five times and gave up).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importCsv, SALES_CSV } from "./01-load-the-csv.ts";
import { chartRows } from "./03-draw-a-chart.ts";

test("an empty chart query is reported as empty", () => {
  const data = importCsv(SALES_CSV, join(mkdtempSync(join(tmpdir(), "empty-chart-")), "data.sqlite"));
  assert.throws(() => chartRows(data, "SELECT month AS x, revenue_usd AS y FROM sales WHERE month = '2023-01'"), /returned no rows/);
  assert.throws(() => chartRows(data, "SELECT month, revenue_usd FROM sales"), /Name the chart query's columns/);
  assert.equal(chartRows(data, "SELECT month AS x, revenue_usd AS y FROM sales LIMIT 2").length, 2);
});
