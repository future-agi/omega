// The recorded OpenAI turns the data-analyst steps run against in CI: no key, no network. Each
// exchange also says what its request must show the model (tools, messages, tool results), so a step
// that sends the wrong thing fails its test. The viz engine's turns are recorded here too.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, type ReplayExpectation, replyExchange, type ReplyOptions } from "@future-agi/omega-core/testing";

const OPENAI = MODELS.openai;
const turn = (reply: ReplyOptions, expect?: ReplayExpectation) => replyExchange(OPENAI, reply, expect);
const call = (id: string, name: string, args: Record<string, string> = {}): ReplyOptions =>
  ({ id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] });

export const ANALYST_TOOLS = ["describe_table", "run_query"];
export const CHART_TOOLS = ["describe_table", "run_query", "draw_chart"];

/** sales.csv, as the test expects to find it: revenue per region for each month. */
export const MONTHS = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"];
export const REVENUE: Readonly<Record<string, readonly number[]>> = {
  North: [12400, 12900, 13300, 13800, 14500, 15100],
  South: [9800, 10600, 12150, 12900, 13800, 14700],
  West: [11200, 11050, 10900, 10700, 10800, 10600]
};

export const SQL = {
  growth: "WITH m AS (SELECT region, " +
    "SUM(CASE WHEN month = '2026-01' THEN revenue_usd END) AS jan, " +
    "SUM(CASE WHEN month = '2026-06' THEN revenue_usd END) AS jun FROM sales GROUP BY region) " +
    "SELECT region, jan, jun, ROUND(100.0 * (jun - jan) / jan, 1) AS growth_pct " +
    "FROM m ORDER BY growth_pct DESC",
  monthly: "SELECT month AS x, region AS series, SUM(revenue_usd) AS y FROM sales " +
    "GROUP BY month, region ORDER BY month, region"
} as const;

export const QUESTIONS = {
  growth: "Which region grew the most from January to June?",
  chart: "Chart monthly revenue by region from January to June.",
  both: "How did each region do from January to June? Chart it."
} as const;

export const ANSWERS = {
  growth: "South grew the most: from $9,800 in January to $14,700 in June, up 50.0%. " +
    "North grew 21.8% and West fell 5.4%.",
  chart: "I drew a line chart of monthly revenue for North, South and West, January to June.",
  both: "South grew the most, up 50.0% from $9,800 to $14,700 a month. North grew 21.8% and " +
    "West fell 5.4%. The chart shows each region month by month."
} as const;

export const CHART = { title: "Monthly revenue by region", type: "line", sql: SQL.monthly };

/**
 * The viz engine's reply: one line chart of the rows, with the KPI tiles, subtitle and source
 * caption its system prompt asks for. `southMarch` is the value it writes for South in March:
 * the data says 12150, and step 3's reply writes 12500 on purpose.
 */
export function vizReply(southMarch = 12150) {
  const points = (region: string) => MONTHS.map((x, i) => ({
    x,
    y: region === "South" && x === "2026-03" ? southMarch : REVENUE[region]![i]!
  }));
  return JSON.stringify({
    title: "Monthly revenue by region",
    subtitle: "January to June 2026",
    source: "Company sales ledger",
    layout: { columns: 1 },
    kpis: [
      { label: "H1 revenue", value: "$221.2k", delta: { label: "+9% vs H2 2025", direction: "up" } },
      { label: "Fastest growth", value: "South", delta: { label: "+50% Jan to Jun", direction: "up" } },
      { label: "June revenue", value: "$40.4k", delta: { label: "+21% vs January", direction: "up" } }
    ],
    charts: [{
      type: "line",
      title: "Monthly revenue by region",
      span: 2,
      axes: { x: { label: "Month" }, y: { label: "Revenue", format: "currency" } },
      series: Object.keys(REVENUE).map((name) => ({ name, points: points(name) }))
    }]
  });
}

/** The row the chart query returns for South in March, as the viz engine is sent it. */
export const SOUTH_MARCH_ROW = '{"x":"2026-03","series":"South","y":12150}';
export const DRIFT = "South 2026-03 is 12500 on the chart, 12150 in the data";

const vizTurn = (id: string, southMarch?: number, userIncludes: string[] = [SOUTH_MARCH_ROW]) =>
  turn({ id, text: vizReply(southMarch) }, { tools: [], userIncludes });

/** The recorded model turns of each step, in the order the run asks for them. */
export const EXCHANGES: Readonly<Record<string, readonly ReplayExchange[]>> = {
  "1": [],
  "2": [
    turn(call("01", "describe_table"), { tools: ANALYST_TOOLS, userIncludes: [QUESTIONS.growth] }),
    turn(call("02", "run_query", { sql: SQL.growth }), { toolResultIncludes: ['"revenue_usd"'] }),
    turn({ id: "03", text: ANSWERS.growth }, {
      toolResultIncludes: ['{"region":"South","jan":9800,"jun":14700,"growth_pct":50}']
    })
  ],
  "3": [
    turn(call("01", "draw_chart", CHART), { tools: CHART_TOOLS, userIncludes: [QUESTIONS.chart] }),
    vizTurn("02", 12500),
    turn({ id: "03", text: ANSWERS.chart }, { toolResultIncludes: ['"id":"sha256-'] })
  ],
  "4": [
    turn(call("01", "draw_chart", CHART), { tools: CHART_TOOLS, userIncludes: [QUESTIONS.chart] }),
    vizTurn("02", 12500),
    vizTurn("03", 12150, [SOUTH_MARCH_ROW, DRIFT]),
    turn({ id: "04", text: ANSWERS.chart }, { toolResultIncludes: [DRIFT] })
  ],
  "5": [
    turn(call("01", "run_query", { sql: SQL.growth }), { tools: CHART_TOOLS, userIncludes: [QUESTIONS.both] }),
    turn(call("02", "draw_chart", CHART), { toolResultIncludes: ['"growth_pct":50'] }),
    vizTurn("03"),
    turn({ id: "04", text: ANSWERS.both }, { toolResultIncludes: ['"refused":[]'] })
  ]
};
