/**
 * @module harness-os/deliverables/viz/below-zero
 *
 * A pie and a stack show how amounts add up, so an amount below zero has no place next to one above zero. When no amount
 * is above zero nothing gets lost: a pie shows the sizes, and the series of a stacked chart stand side by side.
 */

import type { VizChart } from "./types.js";

export function hasAmountAboveZero(chart: VizChart): boolean {
  return chart.series.some((series) => series.points.some((point) => point.y > 0));
}

/** Whether a bar or area chart is drawn as a stack. */
export function isDrawnStacked(chart: VizChart): boolean {
  return (
    chart.stacked === true &&
    (chart.type === "bar" || chart.type === "area") &&
    chart.series.length > 1 &&
    hasAmountAboveZero(chart)
  );
}

/** What the picture of a chart does not show because it is below zero, as an entry of `leftOut`. */
export function belowZeroNotDrawn(chart: VizChart): string | undefined {
  const pie = chart.type === "pie" && hasAmountAboveZero(chart);
  if (!pie && !isDrawnStacked(chart)) return undefined;
  const points = chart.series.flatMap((series) => series.points);
  const count = points.filter((point) => point.y < 0).length;
  if (count === 0) return undefined;
  const [picture, instead] = pie
    ? ["the pie", "a bar chart"]
    : ["the stack", "a chart that is not stacked"];
  const [why, them] = count === 1 ? ["it is", "it"] : ["they are", "them"];
  return `${count} of ${points.length} amounts of ${picture} "${chart.title}", because ${why} below zero (${instead} can show ${them})`;
}
