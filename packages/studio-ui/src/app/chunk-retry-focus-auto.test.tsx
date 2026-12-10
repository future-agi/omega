// @vitest-environment jsdom
// While a failed chunk tries again by itself it offers no Try again (round 10, S5, in place of round 8's R8-3), and focus
// stays where it is in the panel on each attempt; Try again comes, with focus, after the last attempt fails.
import { act, type ComponentType, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrawerChunkShell, ModalDrawerShell } from "./chunk-frame.js";
import { lazyChunk, type ChunkShellState } from "./lazy-chunk.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = { readonly close: () => void };
const cleanups: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => { root.render(element); });
  return host;
}
const settle = () => act(async () => { for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
const retryOf = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');

const frames: readonly { readonly name: string; readonly Shell: ComponentType<Props & ChunkShellState> }[] = [
  { name: "Edit state", Shell: (props) => <ModalDrawerShell {...props} title="Edit state" /> },
  { name: "Run record", Shell: (props) => <DrawerChunkShell {...props} title="Run record" /> }
];

describe.each(frames)("the $name chunk", ({ name, Shell }) => {
  it("keeps focus in place without Try again while the automatic attempt runs, then focuses Try again", async () => {
    let fail: (error: Error) => void = () => undefined;
    const load = vi.fn<() => Promise<ComponentType<Props>>>()
      .mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second"))
      .mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    const Sheet = lazyChunk(load, { label: name, Shell });
    await settle();
    const host = await mount(<Sheet close={() => undefined} />);
    await settle();
    expect(retryOf(host)).toBeNull();
    const close = host.querySelector<HTMLButtonElement>(".drawer-head button")!;
    expect(document.activeElement).toBe(close);

    // The automatic attempt starts and is still pending.
    await act(async () => { vi.advanceTimersByTime(2_000); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
    expect(load).toHaveBeenCalledTimes(3);
    expect(retryOf(host)).toBeNull();
    expect(document.activeElement).toBe(close);

    await act(async () => { fail(new Error("third")); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
    expect(retryOf(host)).not.toBeNull();
    expect(document.activeElement).toBe(retryOf(host));
  });
});
