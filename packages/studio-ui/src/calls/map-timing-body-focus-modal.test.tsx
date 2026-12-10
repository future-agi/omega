// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useModalFocus } from "../app/useModalFocus.js";
import { MapTimingToggle } from "./MapTimingToggle.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Compare() {
  const frame = useRef<HTMLElement>(null);
  useModalFocus(frame, undefined, "button");
  return <aside ref={frame} role="dialog" aria-modal="true" aria-label="Compare"><button type="button">Close</button></aside>;
}

it("ignores Shift+T with body focus while Compare is shown", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const toggle = vi.fn();
  const render = (compare: boolean) => act(async () => { root.render(<>
    <MapTimingToggle timing={false} toggle={toggle} />
    {compare && <Compare />}
  </>); });
  const press = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "T", shiftKey: true, bubbles: true, cancelable: true }));
  try {
    await render(true);
    const frame = host.querySelector<HTMLElement>('[aria-label="Compare"]')!;
    const close = frame.querySelector("button")!;
    vi.spyOn(frame, "getClientRects").mockReturnValue([frame.getBoundingClientRect()] as unknown as DOMRectList);
    expect(document.activeElement).toBe(close);
    close.blur();
    expect(document.activeElement).toBe(document.body);
    const ignored = press();
    expect(toggle).not.toHaveBeenCalled();
    expect(ignored).toBe(true);

    await render(false);
    expect(press()).toBe(false);
    expect(toggle).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});
