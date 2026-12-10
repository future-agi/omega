// @vitest-environment jsdom
// Round 10 (S5): while a failed chunk tries again by itself, its panel says why and which attempt it is, without a Try
// again; Try again comes, with focus, after the last automatic attempt fails, and starts over from attempt 1.
import { act, type ComponentType, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrawerChunkShell, ModalDrawerShell } from "./chunk-frame.js";
import { lazyChunk, type ChunkShellState } from "./lazy-chunk.js";
import { RunsShell } from "../runs/runs-frame.js";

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
const later = () => act(async () => { vi.advanceTimersByTime(2_000); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
const retryOf = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');
const status = (host: HTMLElement) => host.querySelector('[role="status"]')?.textContent;

const frames: readonly { readonly name: string; readonly Shell: ComponentType<Props & ChunkShellState> }[] = [
  { name: "Runs", Shell: RunsShell },
  { name: "Edit state", Shell: (props) => <ModalDrawerShell {...props} title="Edit state" /> },
  { name: "Run record", Shell: (props) => <DrawerChunkShell {...props} title="Run record" /> },
  { name: "Subagents", Shell: (props) => <DrawerChunkShell {...props} title="Subagents" /> }
];

describe.each(frames)("the $name chunk", ({ name, Shell }) => {
  it("offers no Try again during its automatic attempts, then Try again with focus, which starts over", async () => {
    let fail: () => void = () => undefined;
    const load = vi.fn(() => new Promise<ComponentType<Props>>((_, reject) => { fail = () => reject(new Error("failed")); }));
    const failed = () => act(async () => { fail(); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
    const Sheet = lazyChunk(load, { label: name, Shell });
    const host = await mount(<Sheet close={() => undefined} />);
    await failed();
    expect(load).toHaveBeenCalledTimes(1);
    const panel = host.firstElementChild!;

    const automatic = (attempt: number) => {
      expect(retryOf(host)).toBeNull();
      expect(host.textContent).not.toContain("Try again");
      expect(status(host)).toBe(`${name} did not load.`);
      expect(host.textContent).toContain(`The request failed. Attempt ${attempt} of 3. Trying again…`);
      expect(document.activeElement).not.toBe(document.body);
      expect(panel.contains(document.activeElement)).toBe(true);
    };
    automatic(1);
    // The automatic attempt is in flight: the panel keeps the last cause and offers nothing.
    await later();
    expect(load).toHaveBeenCalledTimes(2);
    automatic(1);
    await failed();
    automatic(2);
    await later();
    expect(load).toHaveBeenCalledTimes(3);
    automatic(2);

    await failed();
    const retry = retryOf(host);
    expect(retry?.textContent).toBe("Try again");
    expect(status(host)).toBe(`${name} did not load. Try again.`);
    expect(host.textContent).toContain("The request failed. Attempt 3 of 3.");
    expect(host.textContent).not.toContain("Trying again…");
    expect(document.activeElement).toBe(retry);
    await later();
    expect(load).toHaveBeenCalledTimes(3);

    // Try again starts over at attempt 1, and its automatic attempts offer nothing again.
    await act(async () => { retry!.click(); });
    await settle();
    expect(load).toHaveBeenCalledTimes(4);
    expect(panel.contains(document.activeElement)).toBe(true);
    await failed();
    automatic(1);
    await later();
    expect(load).toHaveBeenCalledTimes(5);
    await failed();
    automatic(2);
  });
});
