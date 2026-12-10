// @vitest-environment jsdom
import { act, useRef, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { KeyedStoreFrame, KeyedStoreShell } from "../memory/memory-frame.js";
import { lazyChunk } from "./lazy-chunk.js";
import { useModalFocus } from "./useModalFocus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type DrawerProps = { close: () => void };
const LoadedStore = ({ close }: DrawerProps): ReactElement =>
  <KeyedStoreFrame close={close} busy={false} takeFocus><p>Store loaded</p></KeyedStoreFrame>;

function Schedules({ close }: DrawerProps): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  return <div ref={root} role="dialog" aria-modal="true" aria-label="Schedules"><button onClick={close}>Close Schedules</button></div>;
}

it("leaves focus off the Keyed store Close when its chunk arrives under a shown Schedules sheet and focus is on the body", async () => {
  let resolve!: (component: typeof LoadedStore) => void;
  const Store = lazyChunk<DrawerProps>(() => new Promise((done) => { resolve = done; }), {
    label: "Keyed store", Shell: KeyedStoreShell
  }, { takeFocus: true });
  function Page() {
    const [schedules, setSchedules] = useState(false);
    const [store, setStore] = useState(false);
    return <>
      <header><button onClick={() => setSchedules(true)}>Schedules</button>
        {schedules && <Schedules close={() => setSchedules(false)} />}</header>
      <button id="open-store" onClick={() => setStore(true)}>Keyed store</button>
      {store && <Store close={() => setStore(false)} />}
    </>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const click = async (selector: string) => {
    const button = host.querySelector<HTMLButtonElement>(selector)!;
    await act(async () => { button.focus(); button.click(); });
  };
  try {
    await act(async () => { root.render(<Page />); });
    await click("#open-store");
    const shellClose = host.querySelector('[aria-label="Close keyed store"]');
    expect(document.activeElement).toBe(shellClose);
    await click("header > button");
    const schedules = host.querySelector<HTMLElement>('[aria-label="Schedules"]')!;
    const closeSchedules = schedules.querySelector("button")!;
    expect(document.activeElement).toBe(closeSchedules);
    // Schedules is shown (jsdom lays nothing out), and focus moves to the page body while it is.
    Object.defineProperty(schedules, "getClientRects", { configurable: true, value: () => ({ length: 1 }) });
    await act(async () => { closeSchedules.blur(); });
    expect(document.activeElement).toBe(document.body);

    await act(async () => { resolve(LoadedStore); });
    expect(host.textContent).toContain("Store loaded");
    expect(shellClose?.isConnected).toBe(false);
    const loadedClose = host.querySelector('[aria-label="Close keyed store"]');
    expect(loadedClose?.isConnected).toBe(true);
    expect(document.activeElement).not.toBe(loadedClose);
    expect(document.activeElement === document.body || schedules.contains(document.activeElement)).toBe(true);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});
