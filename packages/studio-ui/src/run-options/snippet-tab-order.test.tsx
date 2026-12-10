// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { expect, it, vi } from "vitest";
import { tabStops } from "../app/useModalFocus.js";
import { SnippetSheet } from "./SnippetSheet.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const view: StudioRunView = {
  id: "run-1", workflowId: "workflow-1", traceId: "trace-1", status: "succeeded",
  entryId: "entry-1", threadId: null, createdAt: "", updatedAt: "", startedAt: "", endedAt: "",
  output: null, supersteps: 1, steps: [], checkpoints: [{
    id: "checkpoint-1", phase: "after_superstep", superstep: 0, createdAt: "2026-01-01T00:00:00Z",
    completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { input: { message: "Hello" } }
  }]
};

const key = (key: string, shiftKey = false) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
  key, shiftKey, bubbles: true, cancelable: true
}));

it("uses arrows for language tabs and Tabs from the selected language to its code", async () => {
  // jsdom has no layout; tabStops checks visibility separately through hidden.
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<SnippetSheet view={view} origin="https://studio.example.test" close={() => undefined} />); });
    const [curl, typescript] = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(document.activeElement).toBe(curl);
    await act(async () => { key("ArrowRight"); });
    expect(document.activeElement).toBe(typescript);
    expect(typescript?.getAttribute("aria-selected")).toBe("true");
    const panel = document.getElementById(typescript!.getAttribute("aria-controls")!);
    expect(panel?.hasAttribute("hidden")).toBe(false);
    const code = panel!.querySelector("pre");

    expect(key("Tab")).toBe(false);
    expect(document.activeElement === code, `Focused: ${document.activeElement?.textContent}`).toBe(true);
    expect(key("Tab", true)).toBe(false);
    expect(document.activeElement).toBe(typescript);
  } finally {
    act(() => root.unmount());
    host.remove();
    rects.mockRestore();
  }
});

it("skips explicit negative indexes without skipping a native Tab stop", () => {
  const frame = document.createElement("div");
  frame.innerHTML = '<input tabindex=" -2"><button>Action</button><pre tabindex="-2">Code</pre>';
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  try { expect(tabStops(frame).map((element) => element.tagName)).toEqual(["BUTTON"]); }
  finally { rects.mockRestore(); }
});
