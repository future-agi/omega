// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ShortcutsSheet } from "./ShortcutsSheet.js";
import { useEntryKeys, type EntryKeyActions } from "./useEntryKeys.js";
import { useModalFocus } from "./useModalFocus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function key(target: Element, key: string, modifiers: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
  target.dispatchEvent(event);
  return event;
}

async function withWorkspace(check: (host: HTMLElement, actions: EntryKeyActions) => Promise<void>, kind: "compare" | "help") {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const actions = {
    primary: vi.fn(), cancel: vi.fn(), step: vi.fn(), node: vi.fn(), openNode: vi.fn(), fit: vi.fn(), escape: vi.fn(), help: vi.fn(),
    view: vi.fn(() => host.querySelector<HTMLButtonElement>("#map")?.focus()), subagents: vi.fn()
  } satisfies EntryKeyActions;
  const dismiss = vi.fn();
  function Comparison() {
    const dialog = useRef<HTMLElement>(null);
    useModalFocus(dialog, dismiss);
    return <aside ref={dialog} className="drawer" role="dialog" aria-modal="true" aria-label="Compare checkpoints across runs">
      <button type="button" autoFocus onClick={dismiss}>Close</button>
      <button type="button">Reverse comparison</button>
    </aside>;
  }
  function Workspace() {
    useEntryKeys(actions);
    return <><button type="button" id="map">Map</button>{kind === "compare" ? <Comparison /> : <ShortcutsSheet close={actions.escape} />}</>;
  }
  try {
    await act(async () => { root.render(<Workspace />); });
    await check(host, actions);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
  return dismiss;
}

it("keeps the workspace shortcuts from moving focus out of the comparison drawer", async () => {
  await withWorkspace(async (host, actions) => {
    const close = host.querySelector('[role="dialog"] button')!;
    expect(document.activeElement).toBe(close);
    const mapShortcut = key(close, "m");
    expect(document.activeElement).toBe(close);
    for (const pressed of [mapShortcut, key(close, "?"), key(close, "Home"), key(close, "j"), key(close, "f"),
      key(close, "Enter", { ctrlKey: true }), key(close, ".", { ctrlKey: true }), key(close, "s", { altKey: true, code: "KeyS" })]) {
      expect(pressed.defaultPrevented, pressed.key).toBe(false);
    }
    for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(close);
    // Focus in a non-modal drawer does not claim workspace shortcuts.
    close.closest('[role="dialog"]')!.removeAttribute("aria-modal");
    expect(key(close, "m").defaultPrevented).toBe(true);
    expect(actions.view).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(host.querySelector("#map"));
  }, "compare");
});

it("lets a modal own Tab and Escape", async () => {
  const dismiss = await withWorkspace(async (host, actions) => {
    const [close, reverse] = [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
    // jsdom doesn't lay out controls. Make both buttons count as visible to the modal's Tab handler.
    for (const button of [close!, reverse!]) button.getClientRects = () => [button.getBoundingClientRect()] as unknown as DOMRectList;
    expect(key(close!, "Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(reverse);
    expect(key(reverse!, "Escape").defaultPrevented).toBe(true);
    expect(actions.escape).not.toHaveBeenCalled();
  }, "compare");
  expect(dismiss).toHaveBeenCalledTimes(1);
});

it("suppresses workspace keys in the shortcuts sheet but preserves Escape", async () => {
  await withWorkspace(async (host, actions) => {
    const close = host.querySelector('[role="dialog"] button')!;
    expect(key(close, "m").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(close);
    key(close, "Escape");
    expect(actions.escape).toHaveBeenCalledTimes(1);
  }, "help");
});
