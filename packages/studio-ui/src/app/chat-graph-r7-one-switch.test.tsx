// @vitest-environment jsdom
// One Story / Map switch at every width below 1280 px: on a phone, with or without a thread to read, the header holds
// the same Story | Map radio group (History its third choice when there is a thread), there while the map shows too, so
// the map needs no way back of its own and focus comes to the group's Map choice.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ViewToggle } from "./ViewToggle.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function draw(element: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}

describe("the Story / Map switch on a phone without a thread", () => {
  it("is the Story | Map radio group while the story shows, not a lone Map button", () => {
    const page = draw(<ViewToggle mapOpen={false} setMapOpen={() => undefined} segmented={false} mapButton={{ current: null }} />);
    const radios = [...page.querySelectorAll('[role="radiogroup"] [role="radio"]')].map((radio) => radio.getAttribute("data-testid"));
    expect(radios.join(",") === "view-story,map-open", "the group offers Story then Map").toBe(true);
    expect(page.querySelector(".view-toggle-one") === null, "no lone Map button").toBe(true);
    expect(page.querySelector('[data-testid="view-story"]')?.getAttribute("aria-checked") === "true", "Story is the checked choice").toBe(true);
  });

  it("stays while the map shows, Map checked, and its Story choice brings the story back", () => {
    const setMapOpen = vi.fn();
    const ref = { current: null as HTMLElement | null };
    const page = draw(<ViewToggle mapOpen setMapOpen={setMapOpen} segmented={false} mapButton={ref} />);
    expect(page.querySelector('[role="radiogroup"]') !== null, "the group is still in the header with the map shown").toBe(true);
    expect(page.querySelector('[data-testid="map-open"]')?.getAttribute("aria-checked") === "true", "Map is the checked choice").toBe(true);
    expect(ref.current?.getAttribute("data-testid") === "map-open", "focus comes back to the group's Map choice").toBe(true);
    act(() => page.querySelector<HTMLElement>('[data-testid="view-story"]')!.click());
    expect(setMapOpen.mock.calls.length === 1 && setMapOpen.mock.calls[0]![0] === false, "Story closes the map").toBe(true);
  });
});
