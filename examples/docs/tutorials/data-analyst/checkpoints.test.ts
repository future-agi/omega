// "Build a data analyst that charts a CSV": one test per step. Each checks the step's Checkpoint
// lines and the effect the step adds, on what the model was shown as well as on what was stored.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  computeDeliverableId,
  createProviderFromModel,
  isDeliverableError,
  type RunOutput
} from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { importCsv, loadSales, parseCsv, SALES_CSV } from "./01-load-the-csv.ts";
import { analystInstructions, MAX_ROWS, query } from "./02-ask-questions.ts";
import { chartBrief, drawChart, type ChartSpec, type ChartStore } from "./03-draw-a-chart.ts";
import { chartFindings, main as step4 } from "./04-check-the-figures.ts";
import { commandLine, main as step5 } from "./05-analyst.ts";
import { main as checkpoint, runStep } from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";
import {
  ANALYST_TOOLS,
  ANSWERS,
  CHART,
  CHART_TOOLS,
  DRIFT,
  EXCHANGES,
  MONTHS,
  QUESTIONS,
  REVENUE,
  SOUTH_MARCH_ROW,
  SQL,
  vizReply
} from "./replies.ts";

const OPENAI = MODELS.openai;
const VIZ_SYSTEM = /^You are Omega's data-visualization architect/;
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-data-analyst-test-"));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Every chart the store holds, read back from disk. */
async function storedCharts(store: ChartStore) {
  return Promise.all((await store.list()).map(async ({ id }) => store.get(id)));
}

/** The y of every point, per series, of a stored chart. */
const seriesOf = (spec: unknown) =>
  Object.fromEntries((spec as ChartSpec).charts[0]!.series.map((s) => [s.name, s.points.map((p) => p.y)]));

test("sales.csv holds the figures the recorded replies are built from", () => {
  const [header, ...rows] = parseCsv(readFileSync(SALES_CSV, "utf8"));
  assert.deepEqual(header, ["month", "region", "orders", "revenue_usd"]);
  for (const [region, values] of Object.entries(REVENUE)) {
    const csv = rows.filter((row) => row[1] === region);
    assert.deepEqual(csv.map((row) => row[0]), MONTHS);
    assert.deepEqual(csv.map((row) => Number(row[3])), values);
  }
});

test("step 1: parseCsv reads quoted fields, doubled quotes and CRLF line ends", () => {
  assert.deepEqual(parseCsv('name,note\r\n"Lamp, desk","say ""hi"""\r\n\r\nFan,\n'), [
    ["name", "note"],
    ["Lamp, desk", 'say "hi"'],
    ["Fan", ""]
  ]);
});

test("step 1: importCsv infers INTEGER, REAL and TEXT, and refuses a row of the wrong width", () => {
  const dir = tempDir();
  const csv = join(dir, "unit prices.csv");
  writeFileSync(csv, "sku,price,stock,note\nA1,2.50,3,new\nB2,4,7,\n");
  const table = importCsv(csv, join(dir, "prices.sqlite"));
  assert.equal(table.table, "unit_prices");
  assert.deepEqual(table.columns.map((c) => c.type), ["TEXT", "REAL", "INTEGER", "TEXT"]);
  assert.deepEqual(query(table.path, "SELECT SUM(price) AS total FROM unit_prices").rows, [{ total: 6.5 }]);
  writeFileSync(csv, "sku,price\nA1,2.50,extra\n");
  assert.throws(() => importCsv(csv, join(dir, "bad.sqlite")), /Row 2 of .* has 3 fields, not 2\./);
});

test("checkpoint 1: 18 rows in a typed table, and the read-only connection refuses a write", async () => {
  const run = await runStep("1");
  try {
    assert.deepEqual(run.printed, [
      "imported 18 rows into sales: month TEXT, region TEXT, orders INTEGER, revenue_usd INTEGER",
      "best month: North in 2026-06, 15100 USD",
      "DELETE on the read-only connection: attempt to write a readonly database"
    ]);
    assert.equal(run.requests.length, 0, "loading a CSV calls no model");
    const rows = query(join(run.dir, "sales.sqlite"), "SELECT count(*) AS n FROM sales").rows;
    assert.deepEqual(rows, [{ n: 18 }], "the DELETE changed nothing");
  } finally {
    run.cleanup();
  }
});

test("checkpoint 2: the answer quotes the rows SQLite computed", async () => {
  const run = await runStep("2");
  try {
    assert.deepEqual(run.printed, [
      "describe_table ok",
      "run_query ok",
      `  ${SQL.growth}`,
      `answer: ${ANSWERS.growth}`
    ]);
    assert.deepEqual(run.requests[0]!.view.tools, ANALYST_TOOLS);
    assert.equal(run.requests[0]!.view.system, analystInstructions("sales"));
    const described = JSON.parse(run.requests[1]!.view.toolResults[0]!.output);
    assert.equal(described.rows, 18);
    assert.deepEqual(described.columns.map((c: { name: string }) => c.name), ["month", "region", "orders", "revenue_usd"]);
    assert.deepEqual((run.result as RunOutput).toolResults[1]!.content, {
      rows: [
        { region: "South", jan: 9800, jun: 14700, growth_pct: 50 },
        { region: "North", jan: 12400, jun: 15100, growth_pct: 21.8 },
        { region: "West", jan: 11200, jun: 10600, growth_pct: -5.4 }
      ],
      truncated: false
    });
  } finally {
    run.cleanup();
  }
});

test("step 2: the query tool reads only, caps rows, and turns a SQLite error into advice", () => {
  const { path } = loadSales(join(tempDir(), "sales.sqlite"));
  assert.throws(() => query(path, "DELETE FROM sales"), /Send one SELECT: this tool only reads\./);
  assert.throws(() => query(path, "SELECT total FROM sales"), /no such column: total\. Check the columns/);
  const cross = query(path, "SELECT a.month FROM sales a, sales b");
  assert.equal(cross.rows.length, MAX_ROWS);
  assert.equal(cross.truncated, true);
});

test("checkpoint 3: the viz engine is sent the right rows, and a changed figure is stored anyway", async () => {
  const run = await runStep("3");
  try {
    const { result, store } = run.result as { result: RunOutput; store: ChartStore };
    const [chart] = await storedCharts(store);
    assert.deepEqual(run.printed, [
      "draw_chart ok",
      `  ${SQL.monthly}`,
      `answer: ${ANSWERS.chart}`,
      `stored ${chart!.id.slice(0, 19)}…: "Monthly revenue by region"`,
      "  tiles: H1 revenue $221.2k (+9% vs H2 2025); Fastest growth South (+50% Jan to Jun); " +
        "June revenue $40.4k (+21% vs January)",
      "  source: Company sales ledger",
      "  North: 12400, 12900, 13300, 13800, 14500, 15100",
      "  South: 9800, 10600, 12500, 12900, 13800, 14700",
      "  West: 11200, 11050, 10900, 10700, 10800, 10600"
    ]);
    assert.deepEqual(run.requests[0]!.view.tools, CHART_TOOLS);
    const viz = run.requests[1]!.view;
    assert.deepEqual(viz.tools, [], "the viz engine offers the model no tools");
    assert.match(viz.system, VIZ_SYSTEM);
    assert.match(viz.system, /Every point is a given number/);
    assert.ok(viz.messages.some((m) => m.role === "user" && m.text.includes(SOUTH_MARCH_ROW)), "the model was sent 12150");
    assert.equal(seriesOf(chart!.spec).South![2], 12500, "step 3 stores the changed figure");
    assert.equal((chart!.spec as ChartSpec).kpis?.length, 3);
    assert.deepEqual(result.toolResults[0]!.content, { id: chart!.id, title: "Monthly revenue by region" });
  } finally {
    run.cleanup();
  }
});

test("checkpoint 4: the wrong chart is refused, the retry is told why, and only a checked chart is stored", async () => {
  const run = await runStep("4");
  try {
    const { result, store } = run.result as { result: RunOutput; store: ChartStore };
    const charts = await storedCharts(store);
    assert.equal(charts.length, 1, "the refused chart was never stored");
    const [chart] = charts;
    assert.deepEqual(run.printed, [
      "draw_chart ok",
      `  ${SQL.monthly}`,
      `answer: ${ANSWERS.chart}`,
      `check refused attempt 1: ${DRIFT}`,
      `stored ${chart!.id.slice(0, 19)}…: "Monthly revenue by region"`,
      "  tiles: none",
      `  source: sales table: ${SQL.monthly}`,
      "  North: 12400, 12900, 13300, 13800, 14500, 15100",
      "  South: 9800, 10600, 12150, 12900, 13800, 14700",
      "  West: 11200, 11050, 10900, 10700, 10800, 10600"
    ]);
    assert.equal(run.requests.length, 4);
    const retry = run.requests[2]!.view;
    assert.match(retry.system, VIZ_SYSTEM);
    assert.ok(retry.messages.some((m) => m.role === "user" && m.text.includes(DRIFT)), "the retry names the wrong figure");
    assert.deepEqual(seriesOf(chart!.spec), REVENUE);
    assert.equal((chart!.spec as ChartSpec).kpis, undefined, "KPI tiles are not kept");
    assert.deepEqual(result.toolResults[0]!.content, { id: chart!.id, refused: [`attempt 1: ${DRIFT}`], leftOut: [] });
    assert.ok(run.requests[3]!.view.toolResults.some((r) => r.output.includes(DRIFT)), "the analyst's model reads the refusal");
  } finally {
    run.cleanup();
  }
});

test("step 4: chartFindings names changed, extra and missing points, with or without a series column", () => {
  const rows = [{ x: "2026-01", series: "North", y: 10 }, { x: "2026-02", series: "North", y: 20 }];
  const chart = (points: { x: string; y: number }[], name = "North") => ({ title: "t", series: [{ name, points }] });
  assert.deepEqual(chartFindings(chart([{ x: "2026-01", y: 10 }, { x: "2026-02", y: 20 }]), rows), []);
  assert.deepEqual(chartFindings(chart([{ x: "2026-01", y: 10 + 1e-12 }, { x: "2026-02", y: 20 }]), rows), []);
  assert.deepEqual(chartFindings(chart([{ x: "2026-01", y: 11 }, { x: "2026-03", y: 30 }]), rows), [
    "North 2026-01 is 11 on the chart, 10 in the data",
    "North 2026-03 is on the chart but not in the data",
    "North 2026-02 (20) is missing from the chart"
  ]);
  const unnamed = [{ x: "A", y: 1 }, { x: "B", y: 2 }];
  assert.deepEqual(chartFindings(chart([{ x: "A", y: 1 }, { x: "B", y: 2 }], "Revenue"), unnamed), []);
});

/** Step 4's run with the given viz replies, then the analyst's answer. */
function step4Exchanges(vizTexts: string[], answerExpect: string): ReplayExchange[] {
  return [
    EXCHANGES["4"]![0]!,
    ...vizTexts.map((text, i) => replyExchange(OPENAI, { id: `v${i}`, text }, { tools: [] })),
    replyExchange(OPENAI, { id: "end", text: "Done." }, { toolResultIncludes: [answerExpect] })
  ];
}

test("step 4: two wrong charts in a row fail the tool call, and nothing is stored", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = tempDir();
  const { result } = await withReplay({ exchanges: step4Exchanges([vizReply(12500), vizReply(12500)], "No chart matched") }, () =>
    step4(createProviderFromModel(OPENAI), loadSales(join(dir, "sales.sqlite")), join(dir, "charts"))
  );
  const call = result.result.toolResults[0]!;
  assert.equal(call.ok, false);
  assert.match(String(call.error), /No chart matched the data twice\. attempt 1: South 2026-03 is 12500.*attempt 2:/);
  assert.equal((await result.store.list()).length, 0);
});

test("step 4: a second chart the data cannot back is left out, and the matching one is kept", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = tempDir();
  const twoCharts = JSON.parse(vizReply());
  twoCharts.charts.push({
    type: "bar",
    title: "H1 revenue by region",
    series: [{ name: "H1", points: [{ x: "North", y: 82000 }, { x: "South", y: 73950 }, { x: "West", y: 65250 }] }]
  });
  const { result } = await withReplay({ exchanges: step4Exchanges([JSON.stringify(twoCharts)], "H1 revenue by region") }, () =>
    step4(createProviderFromModel(OPENAI), loadSales(join(dir, "sales.sqlite")), join(dir, "charts"))
  );
  assert.deepEqual(result.result.toolResults[0]!.content, {
    id: (await result.store.list())[0]!.id,
    refused: [],
    leftOut: ["H1 revenue by region"]
  });
  const [chart] = await storedCharts(result.store);
  assert.deepEqual((chart!.spec as ChartSpec).charts.map((c) => c.title), ["Monthly revenue by region"]);
});

test("checkpoint 5: the whole analyst answers, charts, and writes the chart as SVG and HTML", async () => {
  const run = await runStep("5");
  try {
    assert.deepEqual(run.printed, [
      "run_query ok",
      `  ${SQL.growth}`,
      "draw_chart ok",
      `  ${SQL.monthly}`,
      `answer: ${ANSWERS.both}`,
      "wrote monthly-revenue-by-region.svg (image/svg+xml)",
      "wrote monthly-revenue-by-region.html (text/html; charset=utf-8)"
    ]);
    const svg = readFileSync(join(run.dir, "out", "monthly-revenue-by-region.svg"), "utf8");
    assert.match(svg, /^<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svg, /Monthly revenue by region/);
    const html = readFileSync(join(run.dir, "out", "monthly-revenue-by-region.html"), "utf8");
    assert.doesNotMatch(html, /<script src=|<link [^>]*href=/, "the HTML needs no other file");
    assert.ok(existsSync(join(run.dir, "out", "data.sqlite")));

    const { store } = run.result as { store: ChartStore };
    const [chart] = await storedCharts(store);
    assert.equal(computeDeliverableId("viz", chart!.spec), chart!.id, "the id is the hash of the spec");
    const json = JSON.parse(new TextDecoder().decode((await store.export(chart!.id, "json")).bytes));
    assert.deepEqual(json, chart!.spec);
    await assert.rejects(store.export(chart!.id, "png"), (error: unknown) =>
      isDeliverableError(error) && error.code === "unsupported_format");
  } finally {
    run.cleanup();
  }
});

test("step 5: the same analyst runs on Anthropic's wire format with no change to the code", async (t) => {
  t.mock.method(console, "log", () => {});
  const model = MODELS.anthropic;
  const turn = (id: string, reply: object, expect = {}) => replyExchange(model, { id, ...reply }, expect);
  const dir = tempDir();
  const { result, requests } = await withReplay({
    exchanges: [
      turn("a1", { toolCalls: [{ id: "toolu_1", name: "draw_chart", arguments: CHART }] }, { tools: [...CHART_TOOLS, "web_search", "web_fetch"] }),
      turn("a2", { text: vizReply() }, { tools: ["web_search", "web_fetch"], userIncludes: [SOUTH_MARCH_ROW] }),
      turn("a3", { text: ANSWERS.chart }, { toolResultIncludes: ['"refused":[]'] })
    ]
  }, () => step5(QUESTIONS.chart, SALES_CSV, createProviderFromModel(model), join(dir, "out")));
  assert.equal(requests[0]!.view.wire, "anthropic-messages");
  assert.match(requests[1]!.view.system, VIZ_SYSTEM);
  assert.equal(result.result.content, ANSWERS.chart);
  assert.ok(existsSync(join(dir, "out", "monthly-revenue-by-region.svg")));
});

test("step 3: draw_chart sends the model an object schema, with `type` as one of its properties", () => {
  // A map with a key named `type` reads as a JSON Schema, so the shorthand would reach the model
  // unconverted, and Vertex AI and OpenAI refuse the request. jsonObjectSchema reads every key as a property.
  const schema = drawChart(undefined as never, undefined as never).inputSchema;
  assert.deepEqual(schema, {
    type: "object",
    properties: {
      title: { type: "string" },
      type: { type: "string", enum: ["line", "bar"] },
      sql: { type: "string" }
    },
    additionalProperties: false,
    required: ["title", "type", "sql"]
  });
});

test("step 3: the brief asks for one chart of exactly the rows", () => {
  const brief = chartBrief({ title: "T", type: "bar", sql: "" }, [{ x: "a", y: 1 }]);
  assert.equal(brief, 'T. Draw one bar chart of these rows, one point per row: x is the x value, ' +
    'y the value, series the series name. Use the values exactly as given.\n[{"x":"a","y":1}]');
});

test("checkpoint.ts prints a step, and model.ts picks the provider from the command line", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await checkpoint("1");
  assert.equal(log.mock.calls.length, 3);
  await assert.rejects(checkpoint("9"), /No tutorial step 9; the steps are 1, 2, 3, 4, 5\./);
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, OPENAI);
  assert.equal(providerFromCommandLine(["node", "step.ts", "q", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", "q", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
});

test("05-analyst.ts reads the question, then a CSV file and a model id in either order", () => {
  const dir = tempDir();
  const csv = join(dir, "orders.CSV");
  writeFileSync(csv, "product,units\nLamp,3\n");
  const argv = (...args: string[]) => ["node", "05-analyst.ts", ...args];
  const question = "revenue: which region grew the most?";
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(argv(question), keys).id, OPENAI, "the question is never the model id");
  assert.deepEqual(commandLine(argv(question)), { question, csv: undefined });
  assert.deepEqual(commandLine(argv("q", MODELS.anthropic)), { question: "q", csv: undefined });
  assert.deepEqual(commandLine(argv("q", MODELS.anthropic, csv)), { question: "q", csv });
  assert.equal(providerFromCommandLine(argv("q", csv, MODELS.anthropic), keys).id, MODELS.anthropic);
  assert.equal(importCsv(csv, join(dir, "orders.sqlite")).table, "orders", "the extension is dropped in any case");
  assert.throws(() => commandLine(argv("q", join(dir, "missing.csv"))), /No CSV file at .*missing\.csv\./);
  assert.throws(() => commandLine(argv("q", csv, csv)), /Pass one CSV file, not /);
});
