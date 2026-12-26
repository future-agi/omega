import { describe, expect, it } from "vitest";

import type { ModelProvider, ModelRequest, ModelResponse } from "../../../types.js";
import { renderChartSvg } from "./charts.js";
import { renderVizBoardSvg } from "./board-svg.js";
import { VizError } from "./errors.js";
import { canonicalizeVizSpec, exportViz, vizContentId } from "./export.js";
import { vizGenerator } from "./generator.js";
import { formatValue, niceTicks } from "./format.js";
import { normalizeVizSpec, toNumber } from "./normalize.js";
import { renderVizHtml } from "./render.js";
import { extractJsonObject, generateVizSpec } from "./spec.js";
import { VIZ_SPEC_VERSION, type VizSpec } from "./types.js";

/** A stub provider returning a fixed body — hermetic, no network. */
function stubProvider(body: string): ModelProvider {
  return {
    id: "stub:test",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: body };
    }
  };
}

/** A loose, model-shaped dashboard object (with numeric strings + an axes bag) for the normalizer to repair. */
const SAMPLE_VIZ = {
  title: "Acme 2025 Revenue",
  subtitle: "Revenue by quarter and by segment",
  source: "Finance model (illustrative)",
  layout: { columns: 2 },
  kpis: [
    { label: "2025 ARR", value: "$7.4M", delta: { label: "+38% YoY", direction: "up", good: true } },
    { label: "Net margin", value: "18%", delta: { label: "-2pts", direction: "down", good: false } }
  ],
  charts: [
    {
      type: "bar",
      title: "Revenue by quarter",
      span: 2,
      stacked: true,
      axes: { x: { label: "Quarter" }, y: { label: "Revenue", format: "currency" } },
      series: [
        { name: "Enterprise", points: [{ x: "Q1", y: "800000" }, { x: "Q2", y: 1100000 }, { x: "Q3", y: 1400000 }, { x: "Q4", y: 1700000 }] },
        { name: "SMB", points: [{ x: "Q1", y: 400000 }, { x: "Q2", y: 500000 }, { x: "Q3", y: 600000 }, { x: "Q4", y: 700000 }] }
      ]
    },
    {
      type: "line",
      title: "Active customers",
      axes: { x: { label: "Quarter" }, y: { label: "Customers", format: "compact" } },
      series: [{ name: "Customers", points: [{ x: "Q1", y: 120 }, { x: "Q2", y: 180 }, { x: "Q3", y: 260 }, { x: "Q4", y: 360 }] }]
    },
    {
      type: "pie",
      title: "Revenue by segment",
      axes: { y: { format: "currency" } },
      series: [{ name: "Segment", points: [{ x: "Enterprise", y: 5000000 }, { x: "SMB", y: 2200000 }, { x: "Self-serve", y: 200000 }] }]
    }
  ]
};

describe("viz normalize", () => {
  it("produces a versioned spec, coerces numeric strings, and keeps ≥2 real charts", () => {
    const spec = normalizeVizSpec(SAMPLE_VIZ);
    expect(spec.version).toBe(VIZ_SPEC_VERSION);
    expect(spec.charts.length).toBe(3);
    expect(spec.charts.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
    // "800000" (a string) is coerced to a number.
    expect(spec.charts[0]!.series[0]!.points[0]!.y).toBe(800000);
    expect(spec.charts[0]!.type).toBe("bar");
    expect(spec.charts[0]!.stacked).toBe(true);
    expect(spec.kpis?.length).toBe(2);
  });

  it("throws invalid_spec when no chart carries numeric data", () => {
    expect(() => normalizeVizSpec({ title: "Empty", charts: [{ type: "bar", series: [] }] })).toThrow(VizError);
  });

  it("folds a pie's slices beyond 8 into a single 'Other' slice (never cycles a 9th hue)", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ x: `S${i}`, y: 10 + i }));
    const spec = normalizeVizSpec({ title: "Wide pie", charts: [{ type: "pie", series: [{ name: "s", points: many }] }] });
    const slices = spec.charts[0]!.series[0]!.points;
    expect(slices.length).toBe(8);
    expect(slices[slices.length - 1]!.x).toBe("Other");
  });

  it("derives a title from the prompt when the model gives none", () => {
    const spec = normalizeVizSpec(
      { charts: SAMPLE_VIZ.charts },
      { input: { prompt: "visualize a startup's 2025 revenue by quarter and by segment" } }
    );
    expect(spec.title.toLowerCase()).toContain("revenue");
    expect(spec.title.toLowerCase()).not.toContain("visualize");
  });
});

describe("viz charts (SVG)", () => {
  const spec = normalizeVizSpec(SAMPLE_VIZ);

  it("renders each chart type to an accessible SVG that references the palette by CSS variable", () => {
    for (const chart of spec.charts) {
      const svg = renderChartSvg(chart);
      expect(svg.startsWith("<svg")).toBe(true);
      expect(svg).toContain(`data-viz-chart="${chart.id}"`);
      expect(svg).toContain('role="img"');
      // marks follow the theme via CSS vars, never hard-coded hex
      expect(svg).toContain("var(--viz-s1)");
      expect(svg).not.toMatch(/fill="#[0-9a-f]{6}"/i);
      // native hover tooltip
      expect(svg).toContain("<title>");
    }
  });

  it("draws a legend for a multi-series chart and none for a single series", () => {
    const bar = renderChartSvg(spec.charts[0]!); // 2 series
    const line = renderChartSvg(spec.charts[1]!); // 1 series
    expect(bar).toContain('class="viz-legend"');
    expect(line).not.toContain('class="viz-legend"');
  });
});

describe("viz amounts below zero", () => {
  const points = (ys: unknown[]) => ys.map((y, i) => ({ x: `K${i}`, y }));
  const make = (chart: object) => {
    const spec = normalizeVizSpec({ charts: [{ title: "Costs", ...chart }] });
    const svg = renderChartSvg(spec.charts[0]!);
    return { svg, marks: [...svg.matchAll(/<title>(.*?)<\/title>/g)].map((mark) => mark[1]), leftOut: spec.leftOut };
  };
  const pie = (ys: unknown[], format?: string) => make({ type: "pie", axes: { y: { format } }, series: [{ name: "s", points: points(ys) }] });
  const two = (type: string, first: unknown[], second: unknown[], stacked = true) =>
    make({ type, stacked, series: [{ name: "A", points: points(first) }, { name: "B", points: points(second) }] });

  it("draws a pie by the sizes of its amounts when none is above zero, with their sign in the words", () => {
    for (const ys of [["(300)", "(100)", 0], ["\u2212300", "\u2212100"], [-300, -100]]) {
      expect(pie(ys)).toMatchObject({ marks: ["K0: -300 (75%)", "K1: -100 (25%)"], leftOut: undefined });
    }
    const arcs = (svg: string) => [...svg.matchAll(/ d="(.*?)"/g)].map((arc) => arc[1]);
    expect(arcs(pie([-300, -100]).svg)).toEqual(arcs(pie([300, 100]).svg));
    expect(pie([-300, -100], "number").svg).toMatch(/viz-donut-value">-400</);
    expect(pie(Array.from({ length: 10 }, () => "(10)")).marks).toHaveLength(8);
  });

  it("names the amounts below zero that a pie does not show next to others", () => {
    const mixed = pie(["(300)", 100, -50, 300]);
    expect(mixed.marks).toEqual(["K1: 100 (25%)", "K3: 300 (75%)"]);
    expect(mixed.leftOut).toEqual(['2 of 4 amounts of the pie "Costs", because they are below zero (a bar chart can show them)']);
    expect(pie([5, -5]).leftOut).toEqual(['1 of 2 amounts of the pie "Costs", because it is below zero (a bar chart can show it)']);
  });

  it("draws the one slice that is left of a pie as a ring", () => {
    const [from, to] = /M(\S+) A\S+ 0 1 1 (\S+)/.exec(pie([200, "(300)"]).svg)!.slice(1);
    expect(from).not.toBe(to);
  });

  it.each(["bar", "area"])("names the amounts below zero that a stacked chart does not show: %s", (type) => {
    const named = ['2 of 4 amounts of the stack "Costs", because they are below zero (a chart that is not stacked can show them)'];
    expect(two(type, ["(300)", 200], [100, "\u221250"]).leftOut).toEqual(named);
    expect(two(type, [300, 200], [100, 0]).leftOut).toBeUndefined();
    expect(two(type, ["(300)", 200], [100, -50], false).leftOut).toBeUndefined();
  });

  it.each(["bar", "area"])("draws the series of a stacked chart side by side when no amount is above zero: %s", (type) => {
    const all = two(type, ["(300)", "(200)"], [-100, 0]);
    expect(all.leftOut).toBeUndefined();
    expect(all.svg).toBe(two(type, ["(300)", "(200)"], [-100, 0], false).svg);
    expect(all.marks).toContain("A · K0: -300");
    expect(all.svg).toContain(">-300</text>");
  });

  it("names nothing in a chart that shows them", () => {
    expect(make({ type: "bar", stacked: true, series: [{ name: "A", points: points([-3, 5]) }] })).toMatchObject({ marks: ["A · K0: -3", "A · K1: 5"], leftOut: undefined });
    expect(two("line", [-3, 5], [1, 2])).toMatchObject({ leftOut: undefined });
  });
});

describe("viz render (HTML dashboard)", () => {
  it("is a pure function: identical spec -> byte-identical HTML", () => {
    const spec = normalizeVizSpec(SAMPLE_VIZ);
    expect(renderVizHtml(spec)).toBe(renderVizHtml(spec));
  });

  it("emits a self-contained dashboard with charts, KPIs, data tables, and no external resources", () => {
    const html = renderVizHtml(normalizeVizSpec(SAMPLE_VIZ));
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).toContain('data-viz-chart="c1"');
    expect(html).toContain('class="viz-kpi"');
    expect(html).toContain("<details");
    expect(html).toContain('id="viz-board-svg"');
    expect(html).not.toContain("<link");
    expect(html).not.toContain("https://");
    expect(html).not.toContain("<img");
  });

  it("HTML-escapes untrusted spec content (no injection)", () => {
    const spec = normalizeVizSpec({
      title: "<script>alert(1)</script>",
      charts: [{ type: "bar", title: "x", series: [{ name: "<b>", points: [{ x: "a", y: 1 }] }] }]
    });
    const html = renderVizHtml(spec);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("honors a forced theme via data-theme", () => {
    const spec = normalizeVizSpec(SAMPLE_VIZ);
    expect(renderVizHtml(spec, { theme: "dark" })).toContain('data-theme="dark"');
  });
});

describe("viz board SVG (export vector)", () => {
  it("composes a single standalone, theme-aware SVG with its own variable definitions", () => {
    const svg = renderVizBoardSvg(normalizeVizSpec(SAMPLE_VIZ));
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("<style>");
    expect(svg).toContain("--viz-s1:");
    expect(svg).toContain("prefers-color-scheme:dark");
    expect(svg).toContain("Acme 2025 Revenue");
  });
});

describe("viz spec generation (stub provider)", () => {
  it("extracts a JSON object from a fenced / prose-wrapped response", () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('Here is your dashboard:\n{"title":"X","charts":[]}\ndone')).toMatchObject({ title: "X" });
    expect(extractJsonObject("no json")).toBeUndefined();
  });

  it("generates + normalizes a spec from a model body", async () => {
    const spec = await generateVizSpec(stubProvider(JSON.stringify(SAMPLE_VIZ)), { prompt: "acme 2025 revenue" });
    expect(spec.charts.length).toBeGreaterThanOrEqual(2);
    expect(spec.metadata?.generator).toBe("stub:test");
    expect(spec.metadata?.prompt).toBe("acme 2025 revenue");
  });

  it("throws generation_failed when the model returns no JSON object", async () => {
    await expect(generateVizSpec(stubProvider("I cannot do that."), { prompt: "x" })).rejects.toBeInstanceOf(VizError);
  });
});

describe("viz export + content address", () => {
  const spec = normalizeVizSpec(SAMPLE_VIZ);

  it("content-addresses a spec: same bytes -> same sha256 id", () => {
    expect(vizContentId(spec)).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(vizContentId(spec)).toBe(vizContentId(normalizeVizSpec(SAMPLE_VIZ)));
    expect(canonicalizeVizSpec(spec)).toContain('"version"');
  });

  it("exports svg / html / json to real bytes and refuses png server-side", async () => {
    const svg = await exportViz(spec, "svg");
    expect(svg.mime).toBe("image/svg+xml");
    expect(new TextDecoder().decode(svg.bytes)).toContain("<svg");
    const html = await exportViz(spec, "html");
    expect(html.mime).toContain("text/html");
    const json = await exportViz(spec, "json");
    expect(json.mime).toBe("application/json");
    await expect(exportViz(spec, "png")).rejects.toMatchObject({ code: "unsupported_format" });
  });
});

describe("viz generator (framework contract)", () => {
  it("is a kind:'viz' generator that generates, renders, and exports", async () => {
    expect(vizGenerator.kind).toBe("viz");
    const { title, spec } = await vizGenerator.generate({ prompt: "acme revenue" }, { gemini: stubProvider(JSON.stringify(SAMPLE_VIZ)) });
    expect(title.length).toBeGreaterThan(0);
    expect((spec as VizSpec).charts.length).toBeGreaterThanOrEqual(2);
    expect(vizGenerator.render(spec as VizSpec)).toContain("<!doctype html>");
    const out = await vizGenerator.export!(spec as VizSpec, "svg");
    expect(out.filename.endsWith(".svg")).toBe(true);
  });
});

describe("viz format helpers", () => {
  it("formats currency, percent, and compact values", () => {
    expect(formatValue(1400000, "currency")).toContain("$");
    expect(formatValue(18, "percent")).toBe("18%");
    expect(formatValue(12000, "compact")).toMatch(/12K/i);
  });

  it("produces nice, ascending y-axis ticks", () => {
    const { ticks, niceMax } = niceTicks(0, 1700000);
    expect(ticks[0]).toBe(0);
    expect(niceMax).toBeGreaterThanOrEqual(1700000);
    expect([...ticks].sort((a, b) => a - b)).toEqual(ticks);
  });

  it("parses human numbers like $1.2M and 3,400", () => {
    expect(toNumber("$1.2M")).toBe(1200000);
    expect(toNumber("3,400")).toBe(3400);
    expect(toNumber("nope")).toBeUndefined();
    expect(["1,234,567.5", "$12,345", "-1,200", "1.5k", "12%"].map(toNumber)).toEqual([1234567.5, 12345, -1200, 1500, 12]);
  });

  it("parses a decimal comma without changing the amount", () => {
    expect(["1.200,50", "EUR 1.234.567,8", "12,5 %", "7 081,25 €", "-0,75", "1,5M"].map(toNumber)).toEqual([1200.5, 1234567.8, 12.5, 7081.25, -0.75, 1500000]);
    expect(["0,750", "-0,750 €"].map(toNumber)).toEqual([0.75, -0.75]);
    expect(["3.456.789", "-3.456.789 €"].map(toNumber)).toEqual([3456789, -3456789]);
  });

  it("takes the point of a word in front of an amount for no decimal mark", () => {
    expect(["Rs. 4,750", "Rs.4,750", "approx. 4,750", "Fr. 640", "ca. Rs. 4,750.25", "U.S. $640"].map(toNumber)).toEqual([4750, 4750, 4750, 640, 4750.25, 640]);
    expect(["Fr.4,750", "approx.4,750.25", "kr.4.750,50", "Fr.4'750", "Rp.4.750.000"].map(toNumber)).toEqual([4750, 4750.25, 4750.5, 4750, 4750000]);
    expect(["USD.75", "$.75", ".75", "USD.750", ".4,750"].map(toNumber)).toEqual([0.75, 0.75, 0.75, 0.75, 0.475]);
  });

  it("reads brackets around a whole amount and a real minus sign as a minus", () => {
    expect(["(640)", "($4,750)", "$(4,750)", "(640) EUR", "(US$640)", "(1.5M)", "(7%)", "(7)%", "(4 750,50 €)"].map(toNumber)).toEqual([-640, -4750, -4750, -640, -640, -1500000, -7, -7, -4750.5]);
    expect(["\u2212640", "\u2212$4,750", "€ \u2212640", "\u22121.5k", "\u2212EUR 640", "Change: \u2212640"].map(toNumber)).toEqual([-640, -4750, -640, -1500, -640, -640]);
    // No certain minus: these are read as before.
    expect(["(-640)", "Team (640)", "(est. 640)", "(est $640)", "\u2013640", "640\u2212", "Non\u2212food 640"].map(toNumber)).toEqual([-640, 640, 640, 640, 640, 640, 640]);
  });

  it("reads a minus between two words as part of the words", () => {
    expect(["Food \u2212 fees 640", "Food \u2212 fees: \u2212640", "Fees \u2212 \u2212640", "\u2212 food \u2212 fees 640"].map(toNumber)).toEqual([640, -640, -640, -640]);
  });

  it("reads a long amount in even time", () => {
    const row = "\u2212".repeat(20_000);
    const start = performance.now();
    expect([`a${row}a 640`, `a ${row} 640`, `${row}640`, `(${row}a 640)`].map(toNumber)).toEqual([640, -640, -640, -640]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  describe("an amount with two readings", () => {
    const chart = (...ys: unknown[]) => {
      const { charts, leftOut } = normalizeVizSpec({ charts: [{ type: "bar", title: "Rent", series: [{ name: "s", points: ys.map((y, i) => ({ x: `r${i}`, y })) }] }] });
      return [charts[0]!.series[0]!.points.map((point) => point.y), leftOut?.[0]];
    };

    it.each([
      [["3.850 €", "640"], [3.85, 640], '1 of 2 amounts of "Rent": "3.850 €" is drawn as 3.85 and can also mean 3850'],
      [["-3.850", 5], [-3.85, 5], '1 of 2 amounts of "Rent": "-3.850" is drawn as -3.85 and can also mean -3850'],
      [["3.850", "1.5", "1,5"], [3.85, 1.5, 1.5], '1 of 3 amounts of "Rent": "3.850" is drawn as 3.85 and can also mean 3850'],
      [["3,850 €", "7,5"], [3850, 7.5], '1 of 2 amounts of "Rent": "3,850 €" is drawn as 3850 and can also mean 3.85'],
      [[`${"about ".repeat(9)}(640)`, 5], [640, 5], '1 of 2 amounts of "Rent": "about about about about about about abo…" is drawn as 640 and can also mean -640'],
      [["Team (640)", "\u2013640"], [640, 640], '2 of 2 amounts of "Rent": "Team (640)" is drawn as 640 and can also mean -640']
    ])("keeps the first one and names the second: %j", (ys, drawn, named) => {
      expect(chart(...ys)).toEqual([drawn, `the second meaning of ${named} (a plain number settles it)`]);
    });

    it.each([
      [["3.850 €", "2.350,50 €"], [3850, 2350.5]],
      [["3.850", "1.234.567"], [3850, 1234567]],
      [["3.850", "0.75"], [3.85, 0.75]],
      [["$3.850", "$1,250,000"], [3.85, 1250000]],
      [["3.850%"], [3.85]],
      [["3.850M"], [3850000]],
      [["0.850"], [0.85]],
      [["3850.125"], [3850.125]],
      [["3,850", 3.85], [3850, 3.85]],
      [["3,850", "0.75"], [3850, 0.75]],
      [["3,850k", "7,5"], [3850000, 7.5]]
    ])("needs no note when the chart or the amount settles it: %j", (ys, drawn) => {
      expect(chart(...ys)).toEqual([drawn, undefined]);
    });
  });

  it("shows a zero in brackets or with a minus as zero, as the saved file does when it is opened again", () => {
    for (const zero of ["(0)", "($0)", "(0.00)", "-0", "\u22120", "-0k", -0]) {
      const spec = normalizeVizSpec({
        title: "T",
        charts: [{ type: "bar", title: "Cost", axes: { y: { format: "currency" } }, series: [{ points: [{ x: "a", y: zero }, { x: "b", y: 5 }] }] }]
      });
      expect(spec.charts[0]!.series[0]!.points[0]!.y, String(zero)).toBe(0);
      expect(renderVizHtml(spec), String(zero)).not.toContain("-$0");
      expect(renderVizHtml(JSON.parse(canonicalizeVizSpec(spec)) as VizSpec), String(zero)).toBe(renderVizHtml(spec));
    }
    expect(toNumber("(0.5)")).toBe(-0.5);
  });

  it("cuts a long amount in a note between two characters, not inside of one", () => {
    const note = (amount: string): string =>
      normalizeVizSpec({ title: "T", charts: [{ type: "bar", title: "Rent", series: [{ points: [{ x: "a", y: amount }, { x: "b", y: 5 }] }] }] }).leftOut!.join();
    // A face, a flag, a family, a hand with a skin tone and a letter with its accent: each stands across the cut.
    for (const character of ["\u{1F600}", "\u{1F1E9}\u{1F1EA}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "\u{1F44B}\u{1F3FD}", "e\u0301"]) {
      const before = "a".repeat(38);
      expect(note(`${before}${character} about (640)`)).toContain(`"${before}…"`);
      expect(note(`${"a".repeat(39 - character.length)}${character} about (640)`)).toContain(`${character}…"`);
    }
  });
});
