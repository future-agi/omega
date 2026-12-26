// @vitest-environment jsdom
// A key that is held down decides one question, not the next one as well; writing in a field goes on.
import type { ReactElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldKeyActs, stopHeldKey } from "./held-key.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});
function draw(element: ReactElement): HTMLElement {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}

const places = (
  <div>
    <button type="button">Approve</button>
    <input />
    <textarea data-testid="answer-raw" />
    <textarea data-testid="decision-reason" />
    <section tabIndex={-1}>a card</section>
  </div>
);
type Mods = Partial<Record<"repeat" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>>;

describe("a held key", () => {
  it.each([
    ["button", "Enter", {}, true],
    ["button", "a", {}, true],
    ["button", " ", {}, false],
    ["button", "Tab", {}, false],
    ["section", "a", {}, true],
    ["section", "Enter", {}, true],
    ["section", "ArrowDown", {}, false],
    ["section", "a", { ctrlKey: true }, false],
    ["input", "a", {}, false],
    ["input", "Backspace", {}, false],
    ["input", "Enter", {}, true],
    ['[data-testid="answer-raw"]', "Enter", {}, false],
    ['[data-testid="answer-raw"]', "Enter", { metaKey: true }, true],
    ['[data-testid="answer-raw"]', "Enter", { ctrlKey: true }, true],
    ['[data-testid="decision-reason"]', "Enter", {}, true],
    ['[data-testid="decision-reason"]', "Enter", { shiftKey: true }, false],
    ['[data-testid="decision-reason"]', "a", {}, false],
  ] as const)("in %s, %s %j: stopped %s", (selector, key, mods: Mods, stopped) => {
    const target = draw(places).querySelector(selector)!;
    const none = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods };
    expect(heldKeyActs({ key, target, ...none, repeat: true })).toBe(stopped);
    // The first press is never touched.
    expect(heldKeyActs({ key, target, ...none, repeat: false })).toBe(false);
  });

  it("goes no further than the place that stops it, and presses nothing", () => {
    const above = vi.fn();
    const button = draw(
      <div onKeyDown={above}>
        <div onKeyDown={stopHeldKey}>
          <button type="button">Approve</button>
        </div>
      </div>,
    ).querySelector("button")!;
    const down = (repeat: boolean) =>
      button.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true }),
      );
    expect([down(false), down(true), down(true)]).toEqual([true, false, false]);
    expect(above).toHaveBeenCalledTimes(1);
  });
});
