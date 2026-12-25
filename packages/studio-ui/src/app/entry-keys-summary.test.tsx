// @vitest-environment jsdom
// Enter and Space open the node of the map that has the focus, and nothing else: a disclosure's own line ("Stop at a step"
// over the map), a button on a node's card and the page itself keep theirs.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useEntryKeys } from "./useEntryKeys.js";

it("opens the map's node with the focus on Enter and Space, and leaves both to everything else", () => {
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
      <>
        <details>
          <summary>Stop at a step</summary>
          <p>Pause after every step</p>
        </details>
        <div className="react-flow__node" data-id="route" tabIndex={0}>
          <button type="button">Show all</button>
        </div>
      </>
    );
  }
  const host = document.body.appendChild(document.createElement("div")),
    root = createRoot(host);
  const enter = (on: Element, key = "Enter") => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    on.dispatchEvent(event);
    return event.defaultPrevented;
  };
  try {
    act(() => root.render(<Workspace />));
    expect([enter(host.querySelector("summary")!), openNode.mock.calls.length]).toEqual([false, 0]);
    expect([enter(host), openNode.mock.calls.length]).toEqual([false, 0]);
    expect([enter(host.querySelector("button")!), openNode.mock.calls.length]).toEqual([false, 0]);
    const node = host.querySelector(".react-flow__node")!;
    expect([enter(node), enter(node, " ")]).toEqual([true, true]);
    expect(openNode.mock.calls).toEqual([["route"], ["route"]]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
