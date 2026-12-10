// @vitest-environment jsdom
import { act, useEffect, useRef, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useEntryKeys, type EntryKeyActions } from "./useEntryKeys.js";
import { useModalFocus } from "./useModalFocus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Dialog({ name, close, hidden }: { name: string; close: () => void; hidden?: boolean }): ReactElement {
  const root = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  useModalFocus(root, close, undefined, hidden !== true);
  useEffect(() => { if (!hidden) button.current?.focus(); }, [hidden]);
  return <div ref={root} role="dialog" aria-modal="true" aria-label={name} hidden={hidden}>
    <button ref={button} onClick={close}>Close {name}</button>
  </div>;
}

function key(key: string): boolean {
  return document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

async function withWorkspace(check: (host: HTMLElement, actions: EntryKeyActions) => Promise<void>): Promise<void> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  const actions = {
    primary: vi.fn(), cancel: vi.fn(), step: vi.fn(), node: vi.fn(), openNode: vi.fn(), fit: vi.fn(), escape: vi.fn(), help: vi.fn(), view: vi.fn()
  } satisfies EntryKeyActions;
  function Workspace(): ReactElement {
    const [compare, setCompare] = useState(true), [schedules, setSchedules] = useState(false);
    useEntryKeys(actions);
    return <><header><button onClick={() => setSchedules(true)}>Schedules</button>
      {schedules && <Dialog name="Schedules" close={() => setSchedules(false)} />}</header>
      <Dialog name="Compare" close={() => setCompare(false)} hidden={!compare} />
    </>;
  }
  try {
    await act(async () => { root.render(<Workspace />); });
    await check(host, actions);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    rects.mockRestore();
  }
}

it("returns focus to Compare when Schedules closes above it", async () => {
  await withWorkspace(async (host, actions) => {
    const compareClose = host.querySelector('[aria-label="Compare"] button')!;
    expect(document.activeElement).toBe(compareClose);
    const headerButton = host.querySelector<HTMLButtonElement>("header > button")!;
    await act(async () => { headerButton.focus(); headerButton.click(); });
    const schedulesClose = host.querySelector('[aria-label="Schedules"] button')!;
    expect(document.activeElement).toBe(schedulesClose);

    await act(async () => { key("Escape"); });
    expect(schedulesClose.isConnected).toBe(false);
    expect(actions.escape).not.toHaveBeenCalled();
    expect(document.activeElement?.textContent).toBe("Close Compare");
    expect(document.activeElement).toBe(compareClose);
  });
});

it("blocks workspace shortcuts outside a visible Compare dialog but not after it is hidden", async () => {
  await withWorkspace(async (host, actions) => {
    const headerButton = host.querySelector<HTMLButtonElement>("header > button")!;
    const compareClose = host.querySelector<HTMLButtonElement>('[aria-label="Compare"] button')!;
    headerButton.focus();
    expect(document.activeElement).toBe(headerButton);
    expect(key("m")).toBe(true);
    expect(actions.view).not.toHaveBeenCalled();

    compareClose.focus();
    await act(async () => { key("Escape"); });
    expect(host.querySelector('[aria-label="Compare"]')!.hasAttribute("hidden")).toBe(true);
    headerButton.focus();
    expect(key("m")).toBe(false);
    expect(actions.view).toHaveBeenCalledOnce();
  });
});
