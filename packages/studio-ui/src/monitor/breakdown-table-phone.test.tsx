// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BreakdownTable } from "./BreakdownTable.js";
import type { MonitorRow, MonitorRowSort } from "./monitor-model.js";

const summarize: MonitorRow = {
  key: "summarize", runs: 20, errors: 10, finished: 19, errorRate: 10 / 19, maxMs: null,
  tokensIn: 0, tokensOut: 0, costUsd: null, unpricedCalls: 0, feedback: []
};
const triage: MonitorRow = { ...summarize, key: "triage", runs: 20, errors: 0, finished: 20, errorRate: 0 };
const total: MonitorRow = { ...summarize, key: "total", runs: 40, finished: 39, errorRate: 10 / 39 };
const props = { by: "entry", rows: [summarize, triage], total, groupsCutBuckets: 0 } as const;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const disclosure = (name: string) => container.querySelector<HTMLElement>(`summary[aria-label="Metrics for ${name}"]`)!;
const toggle = (summary: HTMLElement) => act(async () => {
  const toggled = new Promise((resolve) => summary.closest("details")!.addEventListener("toggle", resolve, { once: true }));
  summary.click();
  await toggled;
});

function shown(element: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node !== null; node = node.parentElement) {
    if (node.hidden || getComputedStyle(node).display === "none") return false;
  }
  return true;
}

describe("breakdown table controls and rates", () => {
  it("keeps closed Metrics content out of the tab order and reveals a labeled error drill on opening", async () => {
    const onViewRuns = vi.fn();
    act(() => root.render(<BreakdownTable {...props} narrow onViewRuns={onViewRuns} />));
    expect([...container.querySelectorAll("summary")].map((summary) => summary.getAttribute("aria-label"))).toEqual([
      "Metrics for summarize", "Metrics for triage", "Metrics for total"
    ]);
    for (const details of container.querySelectorAll("details")) {
      expect(details.open).toBe(false);
      expect(details.querySelectorAll("summary")).toHaveLength(1);
      const controls = [...details.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, [tabindex]")];
      expect(controls.filter((element) => element.tagName !== "SUMMARY" && element.tabIndex >= 0)).toEqual([]);
      expect(details.querySelector("summary")?.tabIndex).toBe(0);
    }

    const summary = disclosure("summarize");
    const row = summary.closest("li")!;
    const errorDrill = () => row.querySelector<HTMLButtonElement>('[data-testid="monitor-row-errors"]');
    expect(errorDrill() !== null && shown(errorDrill()!)).toBe(false);
    await toggle(summary);
    expect(summary.closest("details")?.open).toBe(true);
    const button = errorDrill()!;
    expect(shown(button)).toBe(true);
    expect(button.textContent).toBe("View 10 errors");
    expect(button.getAttribute("aria-label")).toBe("View 10 errors for summarize");
    act(() => button.focus());
    expect(document.activeElement).toBe(button);
    act(() => button.click());
    expect(onViewRuns).toHaveBeenCalledWith("summarize", true, button);
    await toggle(summary);
    expect(errorDrill() !== null && shown(errorDrill()!)).toBe(false);
  });

  it("uses a button style with a visible pressed state for the Plot toggle", () => {
    const togglePlot = vi.fn();
    const render = (selected: ReadonlySet<string>) => act(() => root.render(
      <BreakdownTable {...props} plot={{ selected, full: false, toggle: togglePlot }} />
    ));
    render(new Set());
    const button = container.querySelector<HTMLButtonElement>('[data-testid="monitor-row-plot"]')!;
    expect(button.classList.contains("button")).toBe(true);
    expect(button.classList.contains("link-button")).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.textContent).toBe("Plot");
    act(() => button.click());
    expect(togglePlot).toHaveBeenCalledWith("summarize");
    render(new Set(["summarize"]));
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.textContent).toBe("Plotted");
    expect(button.style.background).toBe("var(--primary-soft)");
  });

  it.each([
    ["errorRate", "Error rate 52.6% · 10 of 19", "Error rate 0% · 0 of 20"],
    ["cost", "Priced cost $0.05", "Priced cost $0.01"],
    ["maxMs", "Max latency 2.4 s", "Max latency 270 ms"]
  ])("updates the one-line %s metric on closed phone cards when Sort by changes", (column, first, second) => {
    const rows = [
      { ...summarize, maxMs: 2400, costUsd: 0.05, unpricedCalls: 2 },
      { ...triage, maxMs: 270, costUsd: 0.01 }
    ];
    const render = (sort?: MonitorRowSort) => root.render(<BreakdownTable {...props} rows={rows} narrow sort={sort ?? null}
      onSort={(column, descending = true) => render({ column, descending })} />);
    act(() => render());
    const select = container.querySelector<HTMLSelectElement>("select")!;
    const compact = (name: string) => {
      const summary = disclosure(name);
      expect(summary.closest("details")?.open).toBe(false);
      return summary.closest("li")!.firstElementChild!;
    };
    expect(compact("summarize").textContent).toContain("Runs 20");
    act(() => {
      select.value = column;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const card = compact("summarize");
    expect(card.textContent).toContain(first);
    expect(card.textContent).not.toContain("Runs 20");
    expect(compact("triage").textContent).toContain(second);
    if (column === "errorRate") expect(card.querySelector(".sr-only")?.textContent).toBe(" finished runs");
    if (column === "cost") expect(card.textContent).not.toContain("unpriced");
  });

  it("shows the finished-run sample size beside the phone row and Total rates", async () => {
    act(() => root.render(<BreakdownTable {...props} narrow />));
    for (const [name, text] of [["summarize", "52.6% (10 of 19)"], ["triage", "0% (0 of 20)"], ["total", "25.6% (10 of 39)"]] as const) {
      const summary = disclosure(name);
      await toggle(summary);
      const label = [...summary.closest("details")!.querySelectorAll("dt")].find((metric) => metric.textContent === "Error rate");
      expect(label?.nextElementSibling?.textContent).toBe(text);
      expect(label?.nextElementSibling?.querySelector(".sr-only")).toBeNull();
    }
  });
});
