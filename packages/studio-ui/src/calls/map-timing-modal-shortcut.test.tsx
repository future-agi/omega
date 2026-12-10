// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MapTimingToggle } from "./MapTimingToggle.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps Shift+T from switching to Timing while a dialog holds focus", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const toggle = vi.fn();
  try {
    await act(async () => { root.render(<>
      <MapTimingToggle timing={false} toggle={toggle} />
      <aside role="dialog" aria-modal="true" aria-label="Compare checkpoints across runs"><button type="button" autoFocus>Close</button></aside>
    </>); });
    const press = () => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "T", shiftKey: true, bubbles: true, cancelable: true })); });
    await press();
    expect(toggle).not.toHaveBeenCalled();
    await act(async () => { root.render(<MapTimingToggle timing={false} toggle={toggle} />); });
    (document.activeElement as HTMLElement | null)?.blur();
    await press();
    expect(toggle).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});
