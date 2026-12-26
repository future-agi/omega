/**
 * @module harness-os/deliverables/viz/board-svg
 *
 * `renderVizBoardSvg` — compose the whole dashboard into ONE standalone, self-contained `<svg>` document: a
 * title block, a KPI row, and every chart stacked as a nested `<svg>`. This is the canonical vector export
 * (`export(spec,"svg")`) and the source the frontend rasterizes to PNG. Being a standalone SVG (not embedded in
 * an HTML page), it carries its OWN `<style>` defining the `--viz-*` palette variables for light + dark, so the
 * marks (which reference those variables) resolve without any host document. Pure + deterministic.
 */

import { deliverableNotes } from "../facts.js";
import { renderChartSvg } from "./charts.js";
import { escapeXml } from "./format.js";
import { vizVarDeclarations, VIZ_DARK, VIZ_LIGHT } from "./palette.js";
import type { VizKpi, VizSpec } from "./types.js";

const BOARD_W = 860;
const PAD = 28;
const CHART_W = BOARD_W - PAD * 2;
const SRC_W = 760; // the chart renderers' native viewBox width

/** Compose the dashboard into a single self-contained, theme-aware SVG document. */
export function renderVizBoardSvg(spec: VizSpec): string {
  let y = PAD;
  const parts: string[] = [];

  parts.push(`<text x="${PAD}" y="${y + 22}" class="viz-board-title">${escapeXml(spec.title)}</text>`);
  y += 34;
  if (spec.subtitle !== undefined) {
    parts.push(`<text x="${PAD}" y="${y + 12}" class="viz-board-sub">${escapeXml(spec.subtitle)}</text>`);
    y += 26;
  }
  for (const line of deliverableNotes(spec).flatMap(wrapNote)) {
    parts.push(`<text x="${PAD}" y="${y + 12}" class="viz-board-sub">${escapeXml(line)}</text>`);
    y += 20;
  }
  y += 6;

  if (spec.kpis !== undefined && spec.kpis.length > 0) {
    const kpis = spec.kpis.slice(0, 4);
    const gap = 14;
    const tileW = (CHART_W - gap * (kpis.length - 1)) / kpis.length;
    kpis.forEach((k, i) => {
      const x = PAD + i * (tileW + gap);
      parts.push(kpiTile(k, x, y, tileW));
    });
    y += 92;
  }

  for (const chart of spec.charts) {
    const svg = renderChartSvg(chart);
    const srcH = chartHeight(svg);
    const dispH = (CHART_W * srcH) / SRC_W;
    parts.push(
      `<text x="${PAD}" y="${y + 14}" class="viz-card-title">${escapeXml(chart.title)}</text>` +
        (chart.subtitle !== undefined ? `<text x="${PAD}" y="${y + 32}" class="viz-card-sub">${escapeXml(chart.subtitle)}</text>` : "")
    );
    const chartY = y + (chart.subtitle !== undefined ? 40 : 24);
    parts.push(
      `<svg x="${PAD}" y="${chartY.toFixed(1)}" width="${CHART_W}" height="${dispH.toFixed(1)}" viewBox="0 0 ${SRC_W} ${srcH}" preserveAspectRatio="xMidYMid meet">${innerOf(svg)}</svg>`
    );
    y = chartY + dispH + 26;
  }

  const height = Math.ceil(y + PAD);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BOARD_W}" height="${height}" viewBox="0 0 ${BOARD_W} ${height}" role="img" aria-label="${escapeXml(spec.title)}">` +
    `<style>${boardStyle()}</style>` +
    `<rect x="0" y="0" width="${BOARD_W}" height="${height}" fill="var(--viz-surface)"/>` +
    parts.join("") +
    `</svg>`
  );
}

/** SVG text does not wrap: break a note at a space, or anywhere in a script that has no spaces. */
function wrapNote(note: string): string[] {
  return note.match(/[\u2e80-\uffff]/) !== null ? (note.match(/.{1,54}/gu) ?? []) : (note.match(/.{1,110}(?:\s|$)|.{1,110}/gu) ?? []);
}

/** One KPI tile drawn as a bordered card with value, label, and a colored delta line. */
function kpiTile(k: VizKpi, x: number, y: number, w: number): string {
  const deltaColor =
    k.delta === undefined
      ? "var(--viz-muted)"
      : (k.delta.good ?? k.delta.direction === "up")
        ? "var(--viz-good)"
        : k.delta.direction === "flat"
          ? "var(--viz-muted)"
          : "var(--viz-critical)";
  const arrow = k.delta === undefined ? "" : k.delta.direction === "up" ? "▲ " : k.delta.direction === "down" ? "▼ " : "— ";
  return (
    `<rect x="${x.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="78" rx="10" fill="var(--viz-plane)" stroke="var(--viz-border)"/>` +
    `<text x="${(x + 14).toFixed(1)}" y="${y + 24}" class="viz-kpi-label">${escapeXml(k.label)}</text>` +
    `<text x="${(x + 14).toFixed(1)}" y="${y + 52}" class="viz-kpi-value">${escapeXml(k.value)}</text>` +
    (k.delta !== undefined
      ? `<text x="${(x + 14).toFixed(1)}" y="${y + 70}" class="viz-kpi-delta" fill="${deltaColor}">${escapeXml(arrow + k.delta.label)}</text>`
      : "")
  );
}

/** The board's own `<style>`: palette variables (light + dark) plus text-class typography. */
function boardStyle(): string {
  return (
    `svg{${vizVarDeclarations(VIZ_LIGHT)}font-family:system-ui,-apple-system,"Segoe UI",sans-serif;}` +
    `@media (prefers-color-scheme:dark){svg{${vizVarDeclarations(VIZ_DARK)}}}` +
    `.viz-board-title{fill:var(--viz-ink);font-size:24px;font-weight:700;}` +
    `.viz-board-sub{fill:var(--viz-ink-2);font-size:14px;}` +
    `.viz-card-title{fill:var(--viz-ink);font-size:15px;font-weight:650;}` +
    `.viz-card-sub{fill:var(--viz-muted);font-size:12px;}` +
    `.viz-kpi-label{fill:var(--viz-muted);font-size:12px;}` +
    `.viz-kpi-value{fill:var(--viz-ink);font-size:26px;font-weight:700;}` +
    `.viz-kpi-delta{font-size:12px;font-weight:600;}` +
    `.viz-tick{fill:var(--viz-muted);font-size:11px;}` +
    `.viz-axis-title{fill:var(--viz-ink-2);font-size:12px;}` +
    `.viz-legend{fill:var(--viz-ink-2);font-size:12px;dominant-baseline:middle;}` +
    `.viz-donut-value{fill:var(--viz-ink);font-size:20px;font-weight:700;}`
  );
}

/** Parse the src viewBox height out of a chart `<svg>` string (defaults sanely if absent). */
function chartHeight(svg: string): number {
  const m = /viewBox="0 0 \d+(?:\.\d+)? (\d+(?:\.\d+)?)"/.exec(svg);
  return m !== null ? Number(m[1]) : 360;
}

/** The inner markup of a chart `<svg>` (strip the outer element so it can be re-wrapped as a nested svg). */
function innerOf(svg: string): string {
  const open = svg.indexOf(">");
  const close = svg.lastIndexOf("</svg>");
  return open >= 0 && close > open ? svg.slice(open + 1, close) : svg;
}
