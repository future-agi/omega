// A data analyst for sales.csv. The chart tool recomputes every figure the model passes and refuses
// a mismatch, so a chart can never show a number the data does not hold.
import { readFileSync } from "node:fs";
import { runAgent, tool } from "@omega/core";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";

type Row = Record<string, string | number>;

/** Parse a plain CSV (no quoted commas): numbers become numbers. */
export function parseCsv(text: string): Row[] {
  const [header, ...lines] = text.trim().split("\n").map((line) => line.split(","));
  return lines.map((cells) => Object.fromEntries(header!.map((name, index) => [name, /^-?\d+(\.\d+)?$/.test(cells[index]!) ? Number(cells[index]) : cells[index]!])));
}

export const ROWS = parseCsv(readFileSync(new URL("./sales.csv", import.meta.url), "utf8"));

/** The sum of `metric` for each value of `groupBy`, in first-seen order. */
export function totals(rows: Row[], groupBy: string, metric: string): Record<string, number> {
  const sums: Record<string, number> = {};
  for (const row of rows) sums[String(row[groupBy])] = (sums[String(row[groupBy])] ?? 0) + Number(row[metric]);
  return sums;
}

const describeTable = tool({
  name: "describe_table",
  description: "The columns of the sales table and its first three rows.",
  inputSchema: {},
  annotations: { readOnly: true },
  execute: () => ({ columns: Object.keys(ROWS[0]!), rows: ROWS.length, sample: ROWS.slice(0, 3) })
});

const totalsTool = tool({
  name: "totals",
  description: "Add up a numeric column for each value of another column, such as revenue_usd by region.",
  inputSchema: { groupBy: "string", metric: "string" },
  annotations: { readOnly: true },
  execute: ({ groupBy, metric }: { groupBy: string; metric: string }) => {
    if (!(groupBy in ROWS[0]!) || !(metric in ROWS[0]!)) throw new Error(`Unknown column. The columns are ${Object.keys(ROWS[0]!).join(", ")}.`);
    return totals(ROWS, groupBy, metric);
  }
});

/** Draws bars after checking each figure; `series` looks like "North=12000,South=9800". */
const drawChart = tool({
  name: "draw_chart",
  description: "Draw a bar chart of revenue_usd by region. series is label=value pairs separated by commas; every value is checked against the data.",
  inputSchema: { title: "string", series: "string" },
  execute: ({ title, series }: { title: string; series: string }) => {
    const actual = totals(ROWS, "region", "revenue_usd");
    const figures = series.split(",").map((pair) => pair.split("=") as [string, string]);
    const wrong = figures.filter(([label, value]) => actual[label] !== Number(value)).map(([label, value]) => `${label}: you sent ${value}, the data says ${actual[label] ?? "nothing"}`);
    if (wrong.length > 0) throw new Error(`The chart was not drawn. ${wrong.join("; ")}. Send the figures from the totals tool.`);
    const widest = Math.max(...Object.values(actual));
    const bars = figures.map(([label, value]) => `${label.padEnd(6)} ${"█".repeat(Math.round((Number(value) / widest) * 30))} ${Number(value).toLocaleString("en-US")}`);
    return { title, chart: [title, ...bars].join("\n"), checked: figures.length };
  }
});

export const QUESTION = "How did each region do over the half year? Chart it.";

export function createModel() {
  const sums = totals(ROWS, "region", "revenue_usd");
  const right = Object.entries(sums).map(([label, value]) => `${label}=${value}`).join(",");
  const wrong = right.replace(/^(\w+)=\d+/, "$1=12000");
  const call = (id: string, name: string, args: Record<string, string>) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
  return liveOrScripted({
    maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 8),
    scripted: {
      id: "scripted-data-analyst",
      turns: [
        call("c1", "describe_table", {}),
        call("c2", "totals", { groupBy: "region", metric: "revenue_usd" }),
        call("c3", "draw_chart", { title: "Revenue by region, Jan to Jun", series: wrong }),
        call("c4", "draw_chart", { title: "Revenue by region, Jan to Jun", series: right }),
        (request) => {
          const [chart] = lastToolOutputs<{ chart: string }>(request);
          const best = Object.entries(sums).sort((a, b) => b[1] - a[1])[0]!;
          return { content: `${best[0]} led with $${best[1].toLocaleString("en-US")} in six months. The chart below was checked against the data.\n${chart?.output.chart}` };
        }
      ]
    }
  });
}

export async function run() {
  const model = createModel();
  return runAgent(
    { name: "Data analyst", instructions: "You answer questions about sales.csv. Total with the totals tool, then draw the chart with draw_chart. If the chart tool refuses a figure, fix it and draw again.", model: model.id, tools: [describeTable, totalsTool, drawChart] },
    QUESTION,
    { providers: [model], maxTurns: 8 }
  );
}

if (process.argv[1] === import.meta.filename) {
  const result = await run();
  console.log(`you: ${QUESTION}`);
  for (const entry of result.messages.flatMap((message) => message.toolCalls ?? [])) {
    const outcome = result.toolResults.find((toolResult) => toolResult.id === entry.id);
    console.log(`${entry.name} ${outcome?.ok ? "ok" : `refused: ${outcome?.error}`}`);
  }
  console.log(`answer: ${result.content}`);
}
