// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { tabStops } from "../app/useModalFocus.js";
import { MonitorControls } from "./MonitorControls.js";
import { defaultMonitorQuery } from "./monitor-model.js";

const clock = () => new Date("2026-11-20T18:20:00.000Z");
let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function ControlsProbe({ narrow }: { narrow: boolean }) {
  const [query, setQuery] = useState(() => defaultMonitorQuery(clock()));
  return <MonitorControls query={query} onChange={setQuery} now={clock} busy={false} narrow={narrow} />;
}

function mount(narrow = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...resolved.call(this), timeZone: "UTC" };
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<ControlsProbe narrow={narrow} />));
}

function radios(label: string) {
  const group = [...container!.querySelectorAll('[role="radiogroup"]')].find((item) => document.getElementById(item.getAttribute("aria-labelledby")!)?.textContent === label);
  expect(group, `radio group for ${label}`).toBeDefined();
  return [...group!.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
}
const key = (target: HTMLElement, name: string) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const checked = (group: HTMLButtonElement[]) => group.find((item) => item.getAttribute("aria-checked") === "true");

it("opens on the last 7 days with Day buckets", () => {
  mount();
  expect(container!.querySelector('[data-testid="monitor-range-7d"]')?.getAttribute("aria-checked")).toBe("true");
  expect(container!.querySelector('[data-testid="monitor-bucket-day"]')?.getAttribute("aria-checked")).toBe("true");
});

it("makes Range, Per and Clock one tab stop each and moves selection and focus by arrow", () => {
  mount();
  const range = radios("Range"), per = radios("Per"), clockGroup = radios("Clock");
  expect(range.map((item) => item.tabIndex)).toEqual([-1, 0, -1]);
  expect(per.map((item) => item.tabIndex)).toEqual([-1, -1, 0]);
  expect(clockGroup.map((item) => item.tabIndex)).toEqual([0, -1]);
  checked(range)!.focus(); key(checked(range)!, "ArrowRight");
  expect(document.activeElement).toBe(range[2]);
  expect(checked(range)?.textContent).toBe("30 days");
  key(range[2]!, "ArrowRight");
  expect(checked(range)?.textContent).toBe("24 hours");
  expect(document.activeElement).toBe(range[0]);
  checked(per)!.focus(); key(checked(per)!, "ArrowDown");
  expect(checked(per)?.textContent).toBe("Day");
  expect(document.activeElement).toBe(per[2]);
  act(() => range[1]!.click());
  checked(per)!.focus(); key(checked(per)!, "ArrowDown");
  expect(checked(per)?.textContent).toBe("Hour"); // The 7-day range cannot use 5-minute buckets.
  expect(document.activeElement).toBe(per[1]);
  checked(clockGroup)!.focus(); key(checked(clockGroup)!, "ArrowLeft");
  expect(checked(clockGroup)?.textContent).toBe("UTC");
  expect(document.activeElement).toBe(clockGroup[1]);
});

it("starts with one summary button on phones and keeps the full controls visible on wide layouts", () => {
  mount(true);
  const summary = container!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
  expect(summary?.textContent).toBe("Last 7 days · Day · Your time · No split");
  const shown = document.getElementById(summary.getAttribute("aria-controls")!)!;
  expect(shown.hidden).toBe(true);
  act(() => summary.click());
  expect(summary.getAttribute("aria-expanded")).toBe("true");
  expect(shown.hidden).toBe(false);
  act(() => radios("Range")[2]!.click());
  expect(summary.textContent).toBe("Last 30 days · Day · Your time · No split");
  act(() => summary.click());
  expect(shown.hidden).toBe(true);
  act(() => root!.render(<ControlsProbe narrow={false} />));
  expect(container!.querySelector('button[aria-expanded]')).toBeNull();
  expect(radios("Range")[1]?.closest("[hidden]")).toBeNull();
});

it("keeps one tab stop per radio group inside the modal focus loop", () => {
  mount(true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  const summary = container!.querySelector<HTMLButtonElement>('[aria-controls="monitor-controls-body"]')!;
  expect(tabStops(container!)).toEqual([summary]);
  act(() => summary.click());
  const radioStops = tabStops(container!).filter((item) => item.getAttribute("role") === "radio");
  expect(radioStops.map((item) => item.textContent)).toEqual(["7 days", "Day", "Your time (UTC)"]);
});
