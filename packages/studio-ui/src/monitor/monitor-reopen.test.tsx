// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MonitorSheet, resetMonitorSession } from "./MonitorSheet.js";
import type { MonitorQuery } from "./monitor-model.js";

vi.mock("./useRunAnalytics.js", () => ({
  useRunAnalytics: (query: MonitorQuery) => ({ load: { kind: "loading", query }, retry: vi.fn() })
}));

function Host() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" data-testid="open-monitor" onClick={() => setOpen(true)}>Monitor</button>
    {open && <MonitorSheet close={() => setOpen(false)} />}
  </>;
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  resetMonitorSession();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-07T16:45:00Z"));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root.render(<Host />));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const byId = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`)!;
const click = (id: string) => act(() => byId(id).click());
const selected = (id: string) => byId(id).getAttribute("aria-checked");
const reopen = () => {
  click("monitor-close");
  expect(byId("monitor-sheet")).toBeNull();
  click("open-monitor");
};
const edit = (id: string, value: string) => act(() => {
  const field = byId<HTMLInputElement>(id);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

it("keeps the chosen relative range and bucket across a clock boundary on reopen", () => {
  click("open-monitor");
  click("monitor-clock-utc");
  click("monitor-range-24h");
  click("monitor-bucket-5m");
  expect(selected("monitor-range-24h")).toBe("true");
  expect(selected("monitor-bucket-5m")).toBe("true");
  vi.setSystemTime(new Date("2026-11-07T18:45:00Z"));
  reopen();
  expect(selected("monitor-range-24h")).toBe("true");
  expect(selected("monitor-bucket-5m")).toBe("true");
  expect(selected("monitor-clock-utc")).toBe("true");
  expect(byId<HTMLInputElement>("monitor-until").value).toBe("2026-11-07T19:00");
});

it("keeps the Custom From and To, Per, Clock, and Split by when reopened", () => {
  click("open-monitor");
  click("monitor-clock-utc");
  edit("monitor-since", "2026-11-06T10:00");
  edit("monitor-until", "2026-11-06T13:00");
  click("monitor-bucket-hour");
  const split = byId<HTMLSelectElement>("monitor-by");
  act(() => { split.value = "model"; split.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(byId("monitor-range-custom")).not.toBeNull();
  expect(byId<HTMLInputElement>("monitor-since").value).toBe("2026-11-06T10:00");
  expect(byId<HTMLInputElement>("monitor-until").value).toBe("2026-11-06T13:00");

  reopen();
  expect(byId<HTMLSelectElement>("monitor-by").value).toBe("model");
  expect(byId("monitor-range-custom")).not.toBeNull();
  expect(byId<HTMLInputElement>("monitor-since").value).toBe("2026-11-06T10:00");
  expect(byId<HTMLInputElement>("monitor-until").value).toBe("2026-11-06T13:00");
  expect(selected("monitor-bucket-hour")).toBe("true");
  expect(selected("monitor-clock-utc")).toBe("true");
});
