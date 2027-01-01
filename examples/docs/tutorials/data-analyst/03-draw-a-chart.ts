// Step 3: the analyst draws charts. draw_chart runs the model's SQL, gives the rows to the viz
// deliverable engine, which asks the model for a chart spec, and keeps the chart in a store.
import {
  createArtifactFs,
  createDeliverableRegistry,
  createDeliverableStore,
  createProviderFromModel,
  jsonObjectSchema,
  runAgent,
  tool,
  vizGenerator,
  type DeliverableArtifact,
  type ModelProvider
} from "@future-agi/omega-core";
import { loadSales, type ImportedTable } from "./01-load-the-csv.ts";
import {
  analystInstructions,
  describeTable,
  MAX_ROWS,
  printRun,
  query,
  runQuery,
  type Row
} from "./02-ask-questions.ts";

export type ChartStore = ReturnType<typeof createDeliverableStore>;

/** Charts kept by content hash under `dir`, drawn by the viz engine with `provider`'s model. */
export function chartStore(provider: ModelProvider, dir: string): ChartStore {
  const registry = createDeliverableRegistry();
  registry.register(vizGenerator); // (1)
  const artifactFs = createArtifactFs({ root: dir });
  return createDeliverableStore({ artifactFs, registry, gemini: provider }); // (2)
}

export type ChartRequest = { title: string; type: "line" | "bar"; sql: string };

/** The rows of a chart query: columns x and y, plus series when there is more than one line. */
export function chartRows(data: ImportedTable, sql: string): Row[] {
  const { rows, truncated } = query(data.path, sql);
  if (truncated) throw new Error(`The query returns more than ${MAX_ROWS} rows. Aggregate first.`);
  // An empty result is a wrong filter, not a naming problem: say so, or a model renames columns forever.
  if (rows.length === 0) throw new Error("The chart query returned no rows. Check its filter values with run_query.");
  if (!rows.every((row) => "x" in row && typeof row.y === "number")) throw new Error("Name the chart query's columns x and y, and series for more than one line.");
  return rows;
}

/** What draw_chart asks the viz engine for: one chart of exactly these rows. */
export function chartBrief({ title, type }: ChartRequest, rows: readonly Row[]) {
  return `${title}. Draw one ${type} chart of these rows, one point per row: x is the x value, ` +
    "y the value, series the series name. Use the values exactly as given.\n" +
    JSON.stringify(rows);
}

export const CHART_INPUT = jsonObjectSchema({ // (1)
  title: "string",
  type: { type: "string", enum: ["line", "bar"] },
  sql: "string"
});

export const CHART_DESCRIPTION = "Draw a chart of a query's rows and keep it. sql is one SELECT " +
  "whose columns are x, y and, for more than one line or group of bars, series.";

export function drawChart(data: ImportedTable, store: ChartStore) {
  return tool({
    name: "draw_chart",
    description: CHART_DESCRIPTION,
    inputSchema: CHART_INPUT,
    annotations: { risk: "low" }, // (2)
    execute: async (request: ChartRequest) => {
      const rows = chartRows(data, request.sql);
      const chart = await store.create({
        kind: "viz",
        prompt: chartBrief(request, rows), // (3)
        options: { maxCharts: 2 }
      });
      return { id: chart.id, title: chart.title };
    }
  });
}

/** The parts of a viz spec this tutorial prints and checks. */
export interface ChartSpec {
  readonly kpis?: readonly { label: string; value: string; delta?: { label: string } }[];
  readonly metadata?: { source?: string };
  readonly charts: readonly {
    readonly title: string;
    readonly series: readonly {
      readonly name: string;
      readonly points: readonly { readonly x: string | number; readonly y: number }[];
    }[];
  }[];
}

/** Print a stored chart: its id, the KPI tiles and source caption, and every series' values. */
export function printChart({ id, title, spec }: DeliverableArtifact) {
  const { kpis = [], metadata, charts } = spec as ChartSpec;
  const tiles = kpis.map((kpi) => `${kpi.label} ${kpi.value} (${kpi.delta?.label ?? "-"})`);
  console.log(`stored ${id.slice(0, 19)}…: "${title}"`);
  console.log(`  tiles: ${tiles.join("; ") || "none"}`);
  console.log(`  source: ${metadata?.source ?? "none"}`);
  for (const series of charts.flatMap((chart) => chart.series)) {
    console.log(`  ${series.name}: ${series.points.map((point) => point.y).join(", ")}`);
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
      tools: [describeTable(sales), runQuery(sales), drawChart(sales, store)]
    },
    "Chart monthly revenue by region from January to June.",
    { providers: [provider] }
  );
  printRun(result);
  for (const { id } of await store.list()) printChart(await store.get(id));
  return { result, store };
}

if (process.argv[1] === import.meta.filename) await main();
