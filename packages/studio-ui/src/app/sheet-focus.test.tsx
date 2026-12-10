// @vitest-environment jsdom
// Focus across a lazy frame's loading and error states.
import { act, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DrawerChunkShell, ModalDrawerShell } from "./chunk-frame.js";
import { lazyChunk } from "./lazy-chunk.js";
import { RunsShell } from "../runs/runs-frame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => { root.render(element); });
  return host;
}

const key = (key: string, shiftKey = false) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));

it("focuses the Run record loading frame and restores its opener", async () => {
  function Record(): ReactElement {
    const [open, show] = useState(false);
    return <><button onClick={() => show(true)}>Open record</button>
      {open && <DrawerChunkShell title="Run record" close={() => show(false)} failed={false} />}</>;
  }
  const host = await mount(<Record />);
  const opener = host.querySelector("button")!;
  await act(async () => { opener.focus(); opener.click(); });
  const close = host.querySelector('[aria-label="Close run record"]');
  expect(document.activeElement).toBe(close);
  await act(async () => { key("Tab"); });
  expect(document.activeElement).toBe(close);
  await act(async () => { key("Escape"); });
  expect(document.activeElement).toBe(opener);
});

const frames = [
  { name: "drawer", Shell: (props: Parameters<typeof DrawerChunkShell>[0]) => <DrawerChunkShell {...props} /> },
  { name: "modal drawer", Shell: (props: Parameters<typeof ModalDrawerShell>[0]) => <ModalDrawerShell {...props} /> },
  { name: "sheet", Shell: RunsShell }
];

it.each(frames)("focuses Try again in the $name on a load error", async ({ Shell }) => {
  let reject!: (error: Error) => void;
  const View = lazyChunk<{ close: () => void }>(() => new Promise((_resolve, fail) => { reject = fail; }),
    { label: "Runs", Shell: (props) => <Shell {...props} title="Runs" /> });
  const host = await mount(<View close={vi.fn()} />);
  // Try again comes with the last attempt's failure; the chunk tries the two before it again by itself.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => { reject(new Error("test failure")); });
    for (let attempt = 2; attempt <= 3; attempt++) {
      await act(async () => { vi.advanceTimersByTime(2_000); });
      await act(async () => { reject(new Error("test failure")); });
    }
  } finally { vi.useRealTimers(); }
  const retry = host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]')!;
  expect(document.activeElement).toBe(retry);
  const close = [...host.querySelectorAll("button")].find((item) => item !== retry)!;
  vi.spyOn(close, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  vi.spyOn(retry, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  await act(async () => { key("Tab"); });
  expect(document.activeElement).toBe(close);
  await act(async () => { key("Tab", true); });
  expect(document.activeElement).toBe(retry);
});
