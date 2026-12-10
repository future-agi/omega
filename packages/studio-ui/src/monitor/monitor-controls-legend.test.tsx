// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tabStops, tabTarget } from "../app/useModalFocus.js";
import { SplitLegend, type MonitorSplitOrder } from "./SplitLegend.js";
import type { MonitorBy, MonitorLineMode } from "./monitor-model.js";

const longName = "customer-support-escalation-triage-with-refund-policy-lookup-and-human-handoff-v2";
const groups = [
  { key: "long", label: longName, colour: 0, runs: 30, errors: 12 },
  { key: "triage", label: "triage", colour: 1, runs: 32, errors: 0 },
  { key: "review", label: "review", colour: 2, runs: 31, errors: 0 },
];
let container: HTMLDivElement;
let root: Root;
const onOnly = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  onOnly.mockClear();
});

function Probe({ width, by = "entry", defaultExpanded }: { width: number; by?: MonitorBy; defaultExpanded?: boolean }) {
  const [mode, setMode] = useState<MonitorLineMode>("errors");
  const [order, setOrder] = useState<MonitorSplitOrder>("errors");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  return <>
    <SplitLegend by={by} groups={groups} more={0} hidden={hidden} mode={mode} order={order} groupsCutBuckets={0}
      narrow={width < 600} defaultExpanded={defaultExpanded} onLines={setMode} onOrder={setOrder}
      onDraw={(key, drawn) => setHidden(drawn ? new Set([...hidden].filter((item) => item !== key)) : new Set([...hidden, key]))}
      onOnly={onOnly} />
    <div data-testid="plot" tabIndex={0}>Runs chart</div>
  </>;
}

const find = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`)!;
const click = (button: HTMLElement) => act(() => button.click());

it("separates choosing groups, drawing a line, and filtering the Monitor", () => {
  act(() => root.render(<Probe width={1440} />));
  const legend = find("monitor-split-legend");
  const lines = legend.querySelector('[role="group"][aria-label="Lines"]')!;
  const caption = document.getElementById(lines.getAttribute("aria-describedby")!);
  expect(caption?.textContent).toBe("Error ranking: groups with 5+ runs first. Smaller groups fill open spots. Checkboxes draw or hide chart lines. Filter to this applies to the whole Monitor.");
  const filter = find("monitor-split-only");
  expect(filter.textContent).toBe("Filter to this");
  expect(filter.getAttribute("aria-label")).toBe(`Filter to this: ${longName} across Monitor`);
  click(filter);
  expect(onOnly).toHaveBeenCalledWith("long");
});

it("explains why the counts overlap beside model rows only", () => {
  act(() => root.render(<Probe width={1440} by="model" />));
  const note = find("monitor-split-legend").querySelector("ul")?.getAttribute("aria-describedby");
  const text = "A run that used several models counts under each one.";
  expect(document.getElementById(note ?? "")?.textContent).toBe(text);
  act(() => root.render(<Probe width={1440} by="entry" />));
  expect(container.textContent).not.toContain(text);
});

it("starts collapsed at 390, lets Tab pass to the chart, and exposes every control when expanded", () => {
  act(() => root.render(<Probe width={390} />));
  const summary = find<HTMLButtonElement>("monitor-split-summary");
  expect(summary, "phone disclosure").not.toBeNull();
  expect(summary.textContent).toContain("Lines: Top 5 by errors · 3 of 3 drawn");
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  const plot = find("plot");
  expect(tabStops(container)).toEqual([summary, plot]);
  expect(tabTarget(tabStops(container), summary, false)).toBe(plot);
  summary.focus();
  click(summary);
  expect(summary.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(summary);
  expect(tabStops(container).map((element) => element.dataset["testid"])).toEqual([
    "monitor-split-summary", "monitor-split-lines-errors", "monitor-split-lines-runs", "monitor-split-lines-chosen",
    "monitor-split-sort-errors", "monitor-split-sort-runs", "monitor-split-sort-name",
    ...groups.flatMap(() => ["monitor-split-toggle", "monitor-split-only"]), "plot",
  ]);
  click(find("monitor-split-lines-runs"));
  click(find("monitor-split-toggle"));
  expect(summary.textContent).toContain("Lines: Top 5 by runs · 2 of 3 drawn");
  expect(onOnly).not.toHaveBeenCalled();
  click(summary);
  expect(tabStops(container)).toEqual([summary, plot]);
});

it("shows every control at 1440 and aligns rows without wrapping long names", () => {
  act(() => root.render(<Probe width={1440} />));
  expect(find("monitor-split-summary")).toBeNull();
  expect(tabStops(container)[0]).toBe(find("monitor-split-lines-errors"));
  const rows = [...container.querySelectorAll<HTMLLIElement>("li[data-split-group]")];
  const columns = rows[0]!.style.gridTemplateColumns;
  expect(columns).not.toBe("");
  expect(rows.map((row) => [row.style.display, row.style.gridTemplateColumns])).toEqual(groups.map(() => ["grid", columns]));
  const name = rows[0]!.querySelector<HTMLElement>("span[title]")!;
  expect(name.title).toBe(longName);
  expect(name.textContent).toBe(longName);
  expect(name.style.whiteSpace).toBe("nowrap");
  expect(name.style.textOverflow).toBe("ellipsis");
});

it("can mount the phone panel expanded for drill-return focus", () => {
  act(() => root.render(<Probe width={390} defaultExpanded />));
  expect(find("monitor-split-summary")?.getAttribute("aria-expanded")).toBe("true");
  expect(tabStops(container)).toContain(find("monitor-split-only"));
});
