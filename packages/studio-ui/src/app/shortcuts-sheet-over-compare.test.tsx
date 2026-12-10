// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShortcutsSheet } from "./ShortcutsSheet.js";
import { useModalFocus } from "./useModalFocus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
beforeEach(() => {
  // jsdom has no layout; give the shown sheets and their controls a rect.
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  cleanups.push(() => { rects.mockRestore(); });
});
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!(); });

function Compare({ close }: { close: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button", true, true);
  return <div ref={root} role="dialog" aria-modal="true" aria-label="Compare">
    <button type="button" onClick={close}>Close Compare</button>
    <button type="button">Reverse comparison</button>
  </div>;
}

async function openSheets() {
  function Workspace({ compare }: { compare: boolean }) {
    const [shortcutsOpen, setShortcutsOpen] = useState(true);
    const [compareOpen, setCompareOpen] = useState(true);
    return <>
      {shortcutsOpen && <ShortcutsSheet close={() => setShortcutsOpen(false)} />}
      {compare && compareOpen && <Compare close={() => setCompareOpen(false)} />}
    </>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
  await act(async () => { root.render(<Workspace compare={false} />); });
  const shortcuts = host.querySelector<HTMLElement>('[aria-labelledby="shortcuts-title"]')!;
  const closeShortcuts = shortcuts.querySelector("button")!;
  expect(document.activeElement).toBe(closeShortcuts);
  await act(async () => { root.render(<Workspace compare />); });
  const compare = host.querySelector<HTMLElement>('[aria-label="Compare"]')!;
  expect(compare).not.toBeNull();
  return { shortcuts, closeShortcuts, compare };
}

async function press(key: string, shiftKey = false) {
  const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
  await act(async () => { document.activeElement!.dispatchEvent(event); });
  return event;
}

it("keeps initial focus in Keyboard shortcuts when linked Compare mounts", async () => {
  const { closeShortcuts } = await openSheets();
  expect(document.activeElement).toBe(closeShortcuts);
});

it.each([["Tab", false], ["Shift+Tab", true]])("wraps %s inside Keyboard shortcuts over Compare", async (_name, shiftKey) => {
  const { closeShortcuts } = await openSheets();
  closeShortcuts.focus();
  const event = await press("Tab", shiftKey);
  expect(document.activeElement).toBe(closeShortcuts);
  expect(event.defaultPrevented).toBe(true);
});

it("lets Escape dismiss Keyboard shortcuts without closing Compare", async () => {
  const { shortcuts, closeShortcuts, compare } = await openSheets();
  closeShortcuts.focus();
  const event = await press("Escape");
  expect(shortcuts.isConnected).toBe(false);
  expect(compare.isConnected).toBe(true);
  expect(event.defaultPrevented).toBe(true);
});
