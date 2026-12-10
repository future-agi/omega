// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useModalFocus } from "../app/useModalFocus.js";
import { Composer } from "./Composer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Schedules() {
  const frame = useRef<HTMLDivElement>(null);
  useModalFocus(frame, undefined, "button");
  return <div ref={frame} role="dialog" aria-modal="true" aria-label="Schedules"><button>Close Schedules</button></div>;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
});

function render(kind: "running" | "idle", schedules = false) {
  act(() => { root.render(<>
    {schedules && <Schedules />}
    <Composer entryId="composer-focus" agent="Support" schema={null} lastInput={undefined} phase={{ kind }}
      onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />
  </>); });
}

it.each(["Schedules Close", "body"])("leaves focus on %s when a turn finishes under Schedules", (where) => {
  render("running");
  render("running", true);
  const close = host.querySelector<HTMLButtonElement>('[aria-label="Schedules"] button')!;
  expect(document.activeElement).toBe(close);
  if (where === "body") close.blur();
  const focused = where === "body" ? document.body : close;
  expect(document.activeElement).toBe(focused);

  render("idle", true);

  expect(host.querySelector('[data-testid="run-submit"]')).not.toBeNull();
  expect(document.activeElement).toBe(focused);
});

it("focuses the run input when a turn finishes without a modal", () => {
  render("running");
  expect(document.activeElement).toBe(document.body);
  render("idle");
  expect(document.activeElement).toBe(host.querySelector("#run-input"));
});
