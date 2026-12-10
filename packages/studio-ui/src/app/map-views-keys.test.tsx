// @vitest-environment jsdom
// [Map | Timing | History] in the map's head and Story / Map / History in the header below 1280 px, by pointer and
// keyboard: one Tab stop each, arrows move the choice, Space or Enter picks, a click on the shown Timing or History
// brings the map back, and Shift+T toggles Timing from anywhere but a field.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MapTimingToggle } from "../calls/MapTimingToggle.js";
import { ViewToggle } from "./ViewToggle.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.useRealTimers(); });

function draw(element: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}
const byId = (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
const key = (target: Element, name: string, init: KeyboardEventInit = {}) =>
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })); });
const click = (target: Element) => act(() => { (target as HTMLElement).click(); });

describe("[Map | Timing | History] in the map's head", () => {
  const views = (timingShown = false, historyShown = false) => {
    const timing = { shown: timingShown, toggle: vi.fn() };
    const history = { shown: historyShown, toggle: vi.fn() };
    draw(<MapTimingToggle timing={timing} history={history} />);
    return { timing, history };
  };

  it("is one radio group with the shown choice its one Tab stop", () => {
    views(false, true);
    expect(host!.querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
    expect([...host!.querySelectorAll('[tabindex="0"]')].map((element) => element.getAttribute("data-testid"))).toEqual(["map-history-tab"]);
  });

  it("Timing and History toggle on a click; Map closes what is in its place", () => {
    const shown = views(true, false);
    click(byId("map-timing-toggle"));
    expect(shown.timing.toggle).toHaveBeenCalledTimes(1);
    click(byId("map-view-map"));
    expect(shown.timing.toggle).toHaveBeenCalledTimes(2);
    expect(shown.history.toggle).not.toHaveBeenCalled();
    act(() => root?.unmount()); host?.remove();
    const other = views(false, true);
    click(byId("map-view-map"));
    expect(other.history.toggle).toHaveBeenCalledTimes(1);
    expect(other.timing.toggle).not.toHaveBeenCalled();
  });

  it("arrows move the choice and the focus; Space picks the focused choice", () => {
    const { timing, history } = views();
    byId("map-view-map").focus();
    key(byId("map-view-map"), "ArrowRight");
    expect(timing.toggle).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.getAttribute("data-testid")).toBe("map-timing-toggle");
    key(byId("map-view-map"), "ArrowLeft");
    expect(history.toggle).toHaveBeenCalledTimes(1);
    key(byId("map-history-tab"), " ");
    expect(history.toggle).toHaveBeenCalledTimes(2);
    key(byId("map-view-map"), "Enter");
    expect([timing.toggle.mock.calls.length, history.toggle.mock.calls.length]).toEqual([1, 2]);
  });

  it("Shift+T toggles Timing from the page, not from a field", () => {
    const { timing } = views();
    key(document.body, "T", { shiftKey: true });
    expect(timing.toggle).toHaveBeenCalledTimes(1);
    const field = document.createElement("input");
    document.body.append(field);
    key(field, "T", { shiftKey: true });
    expect(timing.toggle).toHaveBeenCalledTimes(1);
    field.remove();
  });
});

describe("Story / Map / History in the header", () => {
  it("on a phone, Story or Map closes History first, and Map then shows the map", () => {
    vi.useFakeTimers();
    const setMapOpen = vi.fn();
    const history = { shown: true, toggle: vi.fn() };
    draw(<ViewToggle mapOpen setMapOpen={setMapOpen} segmented={false} mapButton={{ current: null }} history={history} />);
    click(byId("view-story"));
    expect([history.toggle.mock.calls.length, setMapOpen.mock.calls]).toEqual([1, [[false]]]);
    click(byId("map-open"));
    expect(history.toggle).toHaveBeenCalledTimes(2);
    act(() => { vi.runAllTimers(); });
    expect(setMapOpen.mock.calls.at(-1)).toEqual([true]);
  });

  it("arrows step Story, Map, History and round again", () => {
    const setMapOpen = vi.fn();
    const history = { shown: false, toggle: vi.fn() };
    draw(<ViewToggle mapOpen={false} setMapOpen={setMapOpen} segmented mapButton={{ current: null }} history={history} />);
    key(byId("view-story"), "ArrowRight");
    expect(setMapOpen).toHaveBeenLastCalledWith(true);
    key(byId("view-story"), "ArrowLeft");
    expect(history.toggle).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.getAttribute("data-testid")).toBe("history-open");
  });

  it("puts the Map choice in the ref focus comes back to", () => {
    const ref = { current: null as HTMLElement | null };
    draw(<ViewToggle mapOpen={false} setMapOpen={() => undefined} segmented={false} mapButton={ref} history={{ shown: false, toggle: () => undefined }} />);
    expect(ref.current?.getAttribute("data-testid")).toBe("map-open");
  });
});
