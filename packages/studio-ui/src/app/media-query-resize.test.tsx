// @vitest-environment jsdom
// A layout breakpoint follows the window on a resize, from a fresh media query list: in WebKit at 390 px, after a resize
// from 1440, the story and the map stayed side by side (the page was 536 px wide) while a fresh read said one column.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMediaQuery } from "./hooks.js";

function Wide() {
  return <p data-testid="wide">{String(useMediaQuery("(min-width: 1280px)"))}</p>;
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let width = 1440;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  width = 1440;
  // Each list answers for the width it was asked at (a list held from before a resize keeps its old answer) and fires no
  // change event of its own.
  vi.stubGlobal("matchMedia", (query: string) => {
    const matches = width >= 1280;
    return { matches, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined,
      addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => true };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Wide />));
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const shown = () => host!.querySelector('[data-testid="wide"]')!.textContent;

describe("useMediaQuery asks a fresh list when the window resizes", () => {
  it("goes to one column at 390 px with no change event, and back at 1440", () => {
    expect(shown()).toBe("true");
    width = 390;
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(shown()).toBe("false");
    width = 1440;
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(shown()).toBe("true");
  });

  it("removes its resize listener when it unmounts", () => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    act(() => root!.render(<p />));
    act(() => root!.render(<Wide />));
    const listener = added.mock.calls.find(([type]) => type === "resize")?.[1];
    expect(listener).toBeTypeOf("function");
    act(() => root!.unmount());
    root = undefined;
    expect(removed.mock.calls.some(([type, fn]) => type === "resize" && fn === listener)).toBe(true);
  });
});
