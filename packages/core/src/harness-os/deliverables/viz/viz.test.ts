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

  it("draws a full ring when only one pie slice is positive", () => {
    const points = [{ x: "Passed", y: 10 }, { x: "Failed", y: 0 }];
    const pie = normalizeVizSpec({ charts: [{ type: "pie", series: [{ name: "Jobs", points }] }] }).charts[0]!;
    const svg = renderChartSvg(pie);
    expect(svg).toContain("<title>Passed: 10 (100%)</title>");
    expect(svg.match(/ A/g)).toHaveLength(4);
  });

  it("draws every bar of several series beside the others, however many points there are", () => {
    const names = ["A", "B", "C"];
    for (const points of [4, 60, 500]) {
      const spec = normalizeVizSpec({
        title: "Many",
        charts: [
          {
            type: "bar",
            title: "Many",
            series: names.map((name) => ({
              name,
              points: Array.from({ length: points }, (_, i) => ({ x: `p${i}`, y: 5 })),
            })),
          },
        ],
      });
      const left = [...renderChartSvg(spec.charts[0]!).matchAll(/<path d="M([\d.]+),[^"]*" fill="var\(--viz-s/gu)].map((bar) => Number(bar[1]));
      expect(left.length).toBeGreaterThanOrEqual(points * 3);
      const bars = left.slice(0, points * 3);
      expect(bars).toEqual([...bars].sort((one, other) => one - other));
    }
  });

  it("draws the points of a long line without the light edge that covers the line", () => {
    const line = (points: number) =>
      renderChartSvg(
        normalizeVizSpec({
          title: "Long",
          charts: [{ type: "line", title: "Long", series: [{ name: "A", points: Array.from({ length: points }, (_, i) => ({ x: `p${i}`, y: i })) }] }],
        }).charts[0]!,
      );
    expect(line(5)).toContain('r="4" stroke="var(--viz-surface)"');
    expect(line(300)).not.toContain('r="4"');
    expect(line(300)).toContain('r="1"');
  });

  it("draws a legend for a multi-series chart and none for a single series", () => {
    const bar = renderChartSvg(spec.charts[0]!); // 2 series
    const line = renderChartSvg(spec.charts[1]!); // 1 series
    expect(bar).toContain('class="viz-legend"');
    expect(line).not.toContain('class="viz-legend"');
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
    expect(["1.200,50", "EUR 1.234.567,8", "12,5 %", "1 234,56 €", "-0,75", "1,5M", "0,125", "1200,5"].map(toNumber)).toEqual([1200.5, 1234567.8, 12.5, 1234.56, -0.75, 1500000, 0.125, 1200.5]);
  });

  it("reads all amounts of one chart in the same way", () => {
    const read = (...columns: (string | number)[][]) =>
      normalizeVizSpec({
        title: "Sales",
        charts: [{ type: "bar", title: "Sales", series: columns.map((ys) => ({ name: "A", points: ys.map((y, i) => ({ x: `p${i}`, y })) })) }],
      }).charts[0]!.series.map((s) => s.points.map((p) => p.y));
    // One amount that can only have a decimal comma decides for all of them, in every series.
    expect(read(["1.200,50", "3.400"])).toEqual([[1200.5, 3400]]);
    expect(read(["12,500", "1.250.000", "€ 3.400"], ["0,125", 7])).toEqual([[12.5, 1250000, 3400], [0.125, 7]]);
    expect(read(["1200,5", "12,500", "2,5 Mio"])).toEqual([[1200.5, 12.5, 2.5]]);
    // Nothing says it: as before.
    expect(read(["3,400", "12,500"])).toEqual([[3400, 12500]]);
    expect(read(["3.400", "2.100"])).toEqual([[3.4, 2.1]]);
    expect(read(["1,234.5", "3,400"])).toEqual([[1234.5, 3400]]);
    // Both ways in one chart: each amount for itself.
    expect(read(["12,5", "12.5", "3.400"])).toEqual([[12.5, 12.5, 3.4]]);
  });
});
