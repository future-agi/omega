// @vitest-environment jsdom
import { act, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DrawerChunkShell } from "./chunk-frame.js";
import { lazyChunk } from "./lazy-chunk.js";
import { useModalFocus } from "./useModalFocus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Schedules({ close }: { close: () => void }) {
  const root = useRef<HTMLDivElement>(null), closeButton = useRef<HTMLButtonElement>(null);
  useModalFocus(root, close);
  useEffect(() => { closeButton.current?.focus(); }, []);
  return <div ref={root} role="dialog" aria-modal="true" aria-label="Schedules">
    <button>Refresh</button><button ref={closeButton} onClick={close}>Close</button>
  </div>;
}

const key = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

it("keeps focus and Tab in an earlier header modal when the Run record chunk fails", async () => {
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return { length: this.isConnected ? 1 : 0 } as DOMRectList;
  });
  let reject!: (error: Error) => void;
  const Record = lazyChunk<{ close: () => void }>(() => new Promise((_resolve, fail) => { reject = fail; }), {
    label: "Run record", Shell: (props) => <DrawerChunkShell {...props} title="Run record" />
  });
  function Page() {
    const [open, setOpen] = useState(false);
    return <><header><button onClick={() => setOpen(true)}>Schedules</button>
      {open && <Schedules close={() => setOpen(false)} />}</header><Record close={() => undefined} /></>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Page />); });
    const drawerClose = host.querySelector<HTMLButtonElement>('[aria-label="Close run record"]')!;
    expect(document.activeElement).toBe(drawerClose);

    const opener = host.querySelector<HTMLButtonElement>("header > button")!;
    await act(async () => { opener.focus(); opener.click(); });
    const schedules = host.querySelector('[aria-label="Schedules"]')!;
    const [refresh, close] = schedules.querySelectorAll("button");
    expect(document.activeElement).toBe(close);

    // Try again comes with the last attempt's failure; the chunk tries the two before it again by itself.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { reject(new Error("chunk unavailable")); });
      for (let attempt = 2; attempt <= 3; attempt++) {
        await act(async () => { vi.advanceTimersByTime(2_000); });
        await act(async () => { reject(new Error("chunk unavailable")); });
      }
    } finally { vi.useRealTimers(); }
    const retry = host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');
    expect(retry?.textContent).toBe("Try again");
    expect(document.activeElement === close, `Focused: ${document.activeElement?.textContent}`).toBe(true);
    expect(key("Tab")).toBe(false);
    expect(document.activeElement).toBe(refresh);

    await act(async () => { key("Escape"); });
    expect(schedules.isConnected).toBe(false);
    expect(document.activeElement).toBe(opener);
    drawerClose.focus();
    expect(document.activeElement).toBe(retry);
    drawerClose.focus();
    expect(document.activeElement).toBe(drawerClose);
  } finally {
    act(() => root.unmount());
    host.remove();
    rects.mockRestore();
  }
});
