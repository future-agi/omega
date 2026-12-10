// @vitest-environment jsdom
// R5-2: a modal drawer's loading shell (ModalDrawerShell) and its loaded aria-modal drawer are one sheet in the open
// order. When the chunk lands under a Schedules sheet opened after the shell, the loaded drawer takes no focus, and
// Tab and Escape stay with Schedules, whether focus is in Schedules or on the page body.
import { act, useRef, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModalDrawerShell } from "./chunk-frame.js";
import { lazyChunk, type ChunkShellState } from "./lazy-chunk.js";
import { useModalFocus } from "./useModalFocus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type DrawerProps = { close: () => void };

function Schedules({ close }: DrawerProps): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  return <div ref={root} role="dialog" aria-modal="true" aria-label="Schedules">
    <button onClick={close}>Close Schedules</button><button>New schedule</button></div>;
}

/** A loaded modal drawer: its own Close and a second control, focusing `initial` as the sheet does when it opens. */
function loadedDrawer(title: string, initial: string): (props: DrawerProps) => ReactElement {
  return function Loaded({ close }: DrawerProps): ReactElement {
    const root = useRef<HTMLElement>(null);
    useModalFocus(root, close, initial);
    return <aside className="drawer" ref={root} role="dialog" aria-modal="true" aria-label={title}>
      <header className="drawer-head"><h2 tabIndex={-1}>{title}</h2><button onClick={close}>Close {title}</button></header>
      <div className="drawer-body"><p>{title} loaded</p><button>{title} action</button></div>
    </aside>;
  };
}

const SHEETS = [
  { title: "Edit state", initial: ".drawer-head button" },
  { title: "Thread state history", initial: "button" },
  { title: "Evaluators", initial: "h2" },
  { title: "Copy as code", initial: ".drawer-body button" },
  { title: "Deploy", initial: ".drawer-head button" }
] as const;

const cleanups: Array<() => void> = [];
// Everything on the page is laid out (jsdom lays nothing out), so Tab reaches each shown control.
beforeEach(() => {
  const rects = HTMLElement.prototype.getClientRects;
  HTMLElement.prototype.getClientRects = function () { return [this.getBoundingClientRect()] as unknown as DOMRectList; };
  cleanups.push(() => { HTMLElement.prototype.getClientRects = rects; });
});
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!(); });

function key(name: string, shiftKey = false): void {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }));
}

async function mount(title: string, initial: string) {
  let resolve!: (component: (props: DrawerProps) => ReactElement) => void;
  const Sheet = lazyChunk<DrawerProps>(() => new Promise((done) => { resolve = done; }), {
    label: title, Shell: ({ close, failed, retry }: DrawerProps & ChunkShellState) =>
      <ModalDrawerShell title={title} close={close} failed={failed} retry={retry} />
  });
  const state = { schedules: false, sheet: false };
  function Page() {
    const [schedules, setSchedules] = useState(false);
    const [sheet, setSheet] = useState(false);
    state.schedules = schedules; state.sheet = sheet;
    return <>
      <header><button id="open-schedules" onClick={() => setSchedules(true)}>Schedules</button>
        {schedules && <Schedules close={() => setSchedules(false)} />}</header>
      <button id="open-sheet" onClick={() => setSheet(true)}>{title}</button>
      {sheet && <Sheet close={() => setSheet(false)} />}
    </>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
  const click = async (selector: string) => {
    const button = host.querySelector<HTMLButtonElement>(selector)!;
    await act(async () => { button.focus(); button.click(); });
  };
  await act(async () => { root.render(<Page />); });
  await click("#open-sheet");
  const shellClose = host.querySelector<HTMLElement>(`[aria-label="${title}"] button`);
  expect(document.activeElement).toBe(shellClose);
  await click("#open-schedules");
  const schedules = host.querySelector<HTMLElement>('[aria-label="Schedules"]')!;
  const closeSchedules = schedules.querySelector("button")!;
  expect(document.activeElement).toBe(closeSchedules);
  const load = async () => {
    await act(async () => { resolve(loadedDrawer(title, initial)); });
    expect(host.textContent).toContain(`${title} loaded`);
    expect(shellClose?.isConnected).toBe(false);
    return host.querySelector<HTMLElement>(`aside[aria-label="${title}"]`)!;
  };
  return { host, schedules, closeSchedules, state, load };
}

describe.each(SHEETS)("$title loaded under a later-opened Schedules sheet", ({ title, initial }) => {
  it("leaves focus in Schedules; Tab stays in Schedules and Escape closes only Schedules", async () => {
    const { schedules, closeSchedules, state, load } = await mount(title, initial);
    const drawer = await load();
    expect(document.activeElement).toBe(closeSchedules);
    expect(drawer.contains(document.activeElement)).toBe(false);
    await act(async () => { key("Tab"); });
    expect(schedules.contains(document.activeElement)).toBe(true);
    await act(async () => { key("Tab", true); });
    expect(schedules.contains(document.activeElement)).toBe(true);
    await act(async () => { key("Escape"); });
    expect(state.schedules).toBe(false);
    expect(state.sheet).toBe(true);
  });

  it("with focus on the body, takes no focus; Tab enters Schedules and Escape closes only Schedules", async () => {
    const { schedules, closeSchedules, state, load } = await mount(title, initial);
    await act(async () => { closeSchedules.blur(); });
    expect(document.activeElement).toBe(document.body);
    const drawer = await load();
    expect(drawer.contains(document.activeElement)).toBe(false);
    await act(async () => { key("Tab"); });
    expect(schedules.contains(document.activeElement)).toBe(true);
    await act(async () => { closeSchedules.blur(); });
    await act(async () => { key("Escape"); });
    expect(state.schedules).toBe(false);
    expect(state.sheet).toBe(true);
  });
});
