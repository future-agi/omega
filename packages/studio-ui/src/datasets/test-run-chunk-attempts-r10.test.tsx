// @vitest-environment jsdom
// Round 10 (S5), review F1: the dataset view's inline Test run shell says why its chunk failed and which attempt it is
// while it tries again by itself, with no Try again; Try again comes with the last failure and takes focus from the page.
import { act, type ComponentType, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lazyChunk } from "../app/lazy-chunk.js";
import { TestRunShell } from "./test-run-shell.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
const later = () => act(async () => { vi.advanceTimersByTime(2_000); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
const retryOf = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');
const status = (host: HTMLElement) => host.querySelector('[role="status"]')?.textContent;

describe("the Test run chunk in a dataset view", () => {
  it("shows the cause and the attempt with no Try again, then a focused Try again after the third failure", async () => {
    let fail: () => void = () => undefined;
    const load = vi.fn(() => new Promise<ComponentType<object>>((_, reject) => { fail = () => reject(new Error("failed")); }));
    const failed = () => act(async () => { fail(); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
    const Shown = lazyChunk(load, { label: "Test run", Shell: TestRunShell });
    const host = await mount(<Shown />);
    for (const attempt of [1, 2]) {
      await failed();
      expect(retryOf(host)).toBeNull();
      expect(status(host)).toBe("This test run did not load.");
      expect(host.textContent).toContain(`The request failed. Attempt ${attempt} of 3. Trying again…`);
      await later();
    }
    expect(load).toHaveBeenCalledTimes(3);
    await failed();
    const retry = retryOf(host);
    expect(retry?.textContent).toBe("Try again");
    expect(status(host)).toBe("This test run did not load. Try again.");
    expect(host.textContent).toContain("The request failed. Attempt 3 of 3.");
    expect(document.activeElement).toBe(retry);
  });

  it("leaves focus where it is when it is elsewhere on the page", async () => {
    let fail: () => void = () => undefined;
    const load = vi.fn(() => new Promise<ComponentType<object>>((_, reject) => { fail = () => reject(new Error("failed")); }));
    const failed = () => act(async () => { fail(); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
    const Shown = lazyChunk(load, { label: "Test run", Shell: TestRunShell });
    const other = await mount(<input aria-label="Elsewhere" />);
    const host = await mount(<Shown />);
    other.querySelector("input")!.focus();
    for (const _ of [1, 2]) { await failed(); await later(); }
    await failed();
    expect(retryOf(host)).not.toBeNull();
    expect(document.activeElement).toBe(other.querySelector("input"));
  });
});
