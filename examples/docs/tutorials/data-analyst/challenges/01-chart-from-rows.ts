// Challenge 1: draw the chart with no model call. Build the viz spec from the query's rows yourself
// and store it: every point is a row, so there is nothing for a check to catch.
import { createProviderFromModel } from "@future-agi/omega-core";
import { loadSales } from "../01-load-the-csv.ts";
import type { Row } from "../02-ask-questions.ts";
import { chartRows, chartStore, printChart, type ChartRequest } from "../03-draw-a-chart.ts";

/** A viz spec with one chart: one series per value of `series`, one point per row. */
export function specFromRows({ title, type }: ChartRequest, rows: readonly Row[]) {
  const series = new Map<string, { x: string | number; y: number }[]>();
  for (const { x, y, series: name = title } of rows) {
    const point = { x: typeof x === "number" ? x : String(x), y: Number(y) };
    series.set(String(name), [...(series.get(String(name)) ?? []), point]);
  }
  const lines = [...series].map(([name, points]) => ({ name, points }));
  return {
    version: "omega-viz-spec/v1",
    title,
    charts: [{ id: "c1", type, title, series: lines }],
    layout: { columns: 1 }
  };
}

export async function main(sales = loadSales(), charts = ".omega/data-analyst/charts") {
  const store = chartStore(createProviderFromModel("openai:gpt-6-luna"), charts); // (1)
  const request: ChartRequest = {
    title: "Monthly revenue by region",
    type: "line",
    sql: "SELECT month AS x, region AS series, SUM(revenue_usd) AS y FROM sales " +
      "GROUP BY month, region ORDER BY month, region"
  };
  const spec = specFromRows(request, chartRows(sales, request.sql));
  const chart = await store.create({ kind: "viz", spec }); // (2)
  printChart(chart);
  return { chart, store };
}

if (process.argv[1] === import.meta.filename) await main();
