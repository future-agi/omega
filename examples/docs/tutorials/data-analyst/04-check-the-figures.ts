// Step 4: check every figure before a chart is kept. draw_chart compares each point the model wrote
// with the rows its own query returned, retries once with what was wrong, and stores only charts
// whose points all match.
import {
  createProviderFromModel,
  runAgent,
  tool,
  vizGenerator,
  type ModelProvider,
  type RunOutput
} from "@future-agi/omega-core";
import { loadSales, type ImportedTable } from "./01-load-the-csv.ts";
import {
  analystInstructions,
  describeTable,
  printRun,
  runQuery,
  type Row
} from "./02-ask-questions.ts";
import {
  CHART_DESCRIPTION,
  CHART_INPUT,
  chartBrief,
  chartRows,
  chartStore,
  printChart,
  type ChartRequest,
  type ChartSpec,
  type ChartStore
} from "./03-draw-a-chart.ts";

type Chart = ChartSpec["charts"][number];

const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

/** What is wrong with one chart: every point must equal a row, and every row must be a point. */
export function chartFindings(chart: Chart, rows: readonly Row[]): string[] {
  const named = rows.some((row) => row.series !== undefined);
  const key = (series: unknown, x: unknown) => (named ? `${series} ${x}` : String(x));
  const expected = new Map(rows.map((row) => [key(row.series, row.x), Number(row.y)]));
  const findings: string[] = [];
  for (const series of chart.series) {
    for (const point of series.points) {
      const at = key(series.name, point.x);
      const want = expected.get(at);
      if (want === undefined) findings.push(`${at} is on the chart but not in the data`);
      else if (!same(point.y, want)) {
        findings.push(`${at} is ${point.y} on the chart, ${want} in the data`);
      }
      expected.delete(at); // (1)
    }
  }
  for (const [at, want] of expected) findings.push(`${at} (${want}) is missing from the chart`);
  return findings;
}

export function drawChart(data: ImportedTable, store: ChartStore, provider: ModelProvider) {
  return tool({
    name: "draw_chart",
    description: CHART_DESCRIPTION,
    inputSchema: CHART_INPUT,
    annotations: { risk: "low" },
    execute: async (request: ChartRequest) => {
      const rows = chartRows(data, request.sql);
      const refused: string[] = [];
      let findings: string[] = [];
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const wrong = findings.join("; ");
        const retry = findings.length === 0 ? "" : `\nYour last chart was wrong: ${wrong}.`;
        const { spec } = await vizGenerator.generate( // (1)
          { prompt: chartBrief(request, rows) + retry, options: { maxCharts: 2 } },
          { gemini: provider }
        );
        const verdicts = spec.charts.map((chart) => ({
          chart,
          findings: chartFindings(chart, rows)
        }));
        const kept = verdicts.filter((verdict) => verdict.findings.length === 0);
        findings = verdicts.flatMap((verdict) => verdict.findings);
        if (kept.length === 0) {
          refused.push(`attempt ${attempt}: ${findings.join("; ")}`);
          continue;
        }
        const checked = {
          version: spec.version,
          title: request.title,
          charts: kept.map((verdict) => verdict.chart),
          layout: spec.layout,
          metadata: { source: `${data.table} table: ${request.sql}` }
        }; // (2)
        const chart = await store.create({ kind: "viz", spec: checked });
        const leftOut = verdicts.filter((verdict) => verdict.findings.length > 0);
        return { id: chart.id, refused, leftOut: leftOut.map((verdict) => verdict.chart.title) };
      }
      throw new Error(`No chart matched the data twice. ${refused.join(". ")}`); // (3)
    }
  });
}

/** Print what draw_chart refused or left out before it kept a chart. */
export function printChecks(result: RunOutput) {
  for (const call of result.toolResults.filter((toolResult) => toolResult.name === "draw_chart")) {
    const checks = call.content as { refused?: string[]; leftOut?: string[] } | undefined;
    for (const line of checks?.refused ?? []) console.log(`check refused ${line}`);
    for (const title of checks?.leftOut ?? []) console.log(`check left out "${title}"`);
  }
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  sales = loadSales(),
  charts = ".omega/data-analyst/charts"
) {
  const store = chartStore(provider, charts);
  const result = await runAgent(
    {
      name: "Data analyst",
      instructions: `${analystInstructions(sales.table)} Draw charts with draw_chart.`,
      model: provider.id,
      tools: [describeTable(sales), runQuery(sales), drawChart(sales, store, provider)]
    },
    "Chart monthly revenue by region from January to June.",
    { providers: [provider] }
  );
  printRun(result);
  printChecks(result);
  for (const { id } of await store.list()) printChart(await store.get(id));
  return { result, store };
}

if (process.argv[1] === import.meta.filename) await main();
