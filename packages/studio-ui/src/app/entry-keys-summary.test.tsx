// @vitest-environment jsdom
// Enter on a disclosure's own line ("Stop at a step" over the map) opens the disclosure, as on a button: the workspace's Enter,
// which opens the picked step, is not for it.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useEntryKeys } from "./useEntryKeys.js";

it("leaves Enter to a focused disclosure line, and takes it on the page itself", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const openNode = vi.fn();
  function Workspace() {
    useEntryKeys({
      escape() {},
      primary() {},
      cancel() {},
      step() {},
      node() {},
      fit() {},
      help() {},
      openNode,
    });
    return (
      <details>
        <summary>Stop at a step</summary>
        <p>Pause after every step</p>
      </details>
    );
  }
  const host = document.body.appendChild(document.createElement("div")),
    root = createRoot(host);
  const enter = (on: Element) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    on.dispatchEvent(event);
    return event.defaultPrevented;
  };
  try {
    act(() => root.render(<Workspace />));
    expect([enter(host.querySelector("summary")!), openNode.mock.calls.length]).toEqual([false, 0]);
    expect([enter(host), openNode.mock.calls.length]).toEqual([true, 1]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
