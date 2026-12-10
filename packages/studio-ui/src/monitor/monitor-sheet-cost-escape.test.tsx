// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MonitorSheet } from "./MonitorSheet.js";
import type { MonitorQuery } from "./monitor-model.js";

const fixture = JSON.parse(readFileSync(resolve("../studio-protocol/fixtures/run-analytics.json"), "utf8")) as StudioRunAnalytics;
vi.mock("./useRunAnalytics.js", () => ({
  useRunAnalytics: (query: MonitorQuery) => ({ load: { kind: "ready", data: fixture, query }, retry: vi.fn() })
}));

function Host({ narrow }: { readonly narrow: boolean }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" data-testid="open-monitor" onClick={() => setOpen(true)}>Monitor</button>
    {open && <MonitorSheet narrow={narrow} close={() => setOpen(false)} />}
  </>;
}

it.each([
  [false, "button"], [false, "details"], [true, "button"], [true, "details"]
] as const)("scopes Escape to cost first (narrow: %s, focus: %s)", (narrow, focus) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const escape = (target: HTMLElement) => act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  try {
    act(() => root.render(<Host narrow={narrow} />));
    const opener = container.querySelector<HTMLButtonElement>('[data-testid="open-monitor"]')!;
    act(() => { opener.focus(); opener.click(); });
    const info = container.querySelector<HTMLButtonElement>('[data-testid="monitor-cost-info"]')!;
    const details = container.querySelector<HTMLElement>("#monitor-cost-details")!;
    const paragraph = details.querySelector("p")!;
    paragraph.tabIndex = -1;
    act(() => { info.focus(); info.click(); });
    expect(info.getAttribute("aria-expanded")).toBe("true");
    expect(details.hidden).toBe(false);

    const target = focus === "button" ? info : paragraph;
    act(() => target.focus());
    expect(document.activeElement).toBe(target);
    escape(target);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(info.getAttribute("aria-expanded")).toBe("false");
    expect(details.hidden).toBe(true);
    expect(document.activeElement).toBe(info);

    escape(info);
    const plot = container.querySelector<HTMLElement>('[data-testid="monitor-plot-runs"]')!;
    expect(document.activeElement).toBe(plot);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    escape(plot);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
