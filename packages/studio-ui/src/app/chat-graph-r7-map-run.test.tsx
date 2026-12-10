// @vitest-environment jsdom
// The map pane runs on its own: a one-line message and Send in its head (the story's own send), its way back is named
// as the Story | Map toggle names the story, and on a phone the graph keeps the readable floor with room kept for the
// zoom row along its bottom.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { layoutGraph } from "../graph/layout.js";
import { fitPane, MAP_CONTROLS_INSET, MAP_PADDING, MAP_ZOOM_FLOOR } from "../graph/map-scale.js";
import { ROUTER } from "../graph/map-test-runs.js";
import { MapHead, type MapHeadProps } from "./MapHead.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | undefined;
afterEach(() => { host?.remove(); host = undefined; });

const mount = (props: Partial<MapHeadProps>) => {
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(<MapHead back={undefined} where="Turn 1 · Branch 1" preview={false} timing={undefined} mode={undefined}
    closeSheet={undefined} side={null} {...props} />));
  return host;
};

const type = (input: HTMLTextAreaElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => { set.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

describe("the map pane's own run control", () => {
  it("offers a message box and Send that sends what was typed, then clears", () => {
    const run = vi.fn();
    const page = mount({ run: { agent: "Router", send: run } });
    const input = page.querySelector<HTMLTextAreaElement>('[data-testid="map-run-input"]');
    const send = page.querySelector<HTMLButtonElement>('[data-testid="map-run-send"]');
    expect(input !== null && send !== null, "the map head has a message box and a Send button").toBe(true);
    expect(send!.textContent === "Send", "the button says Send, as the composer does").toBe(true);
    expect(send!.disabled, "Send is off while the box is empty").toBe(true);
    type(input!, "Graph run: please take the fast lane");
    expect(send!.disabled, "Send is on once there is a message").toBe(false);
    act(() => send!.click());
    expect(run.mock.calls.length === 1 && run.mock.calls[0]![0] === "Graph run: please take the fast lane", "Send hands the typed message to the story's send").toBe(true);
    expect(input!.value === "", "the box clears once sent").toBe(true);
  });

  it("is not there when the entry cannot take a message", () => {
    const page = mount({ run: undefined });
    expect(page.querySelector('[data-testid="map-run-input"]') === null, "no message box without a send").toBe(true);
  });

  it("names its way back with the toggle's word for the story", () => {
    const page = mount({ back: { ref: createRef<HTMLButtonElement>(), onClick: () => undefined } });
    const text = page.querySelector('[data-testid="map-back"]')?.textContent ?? "";
    expect(text === "← Chat", "the map's way back says Chat, the chat's noun").toBe(true);
  });
});

describe("the map on a phone", () => {
  it("keeps the router readable in a 390 px pane and keeps the zoom row's strip free", () => {
    const { extent } = layoutGraph(ROUTER);
    const width = 390;
    const height = 560;
    const view = fitPane(extent, width, height, false);
    expect(view.zoom >= MAP_ZOOM_FLOOR, "a phone never shrinks the map below the readable floor").toBe(true);
    const bottom = (extent.y + extent.height) * view.zoom + view.y;
    if (extent.height * view.zoom <= height - MAP_CONTROLS_INSET - MAP_PADDING * 2) {
      expect(bottom <= height - MAP_CONTROLS_INSET, "the last card ends above the zoom row").toBe(true);
    }
  });

  it("keeps the readable fit on a wide pane", () => {
    const { extent } = layoutGraph(ROUTER);
    const view = fitPane(extent, 1200, 800, false);
    expect(view.zoom >= 0.85, "a wide pane never shrinks below the readable floor").toBe(true);
  });
});
