// @vitest-environment jsdom
import { act, useEffect, type ComponentType, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { lazyChunk } from "./lazy-chunk.js";
import { RunsShell } from "../runs/runs-frame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = { readonly close: () => void };
const cleanups = new Set<() => void>();
afterEach(() => { for (const cleanup of cleanups) cleanup(); });
async function mount(view: ReactElement): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const unmount = () => { act(() => root.unmount()); host.remove(); cleanups.delete(unmount); };
  cleanups.add(unmount);
  await act(async () => { root.render(view); });
  return { host, unmount };
}

it("starts a fresh load after a failed sheet is closed and opened again", async () => {
  const load = vi.fn<() => Promise<ComponentType<Props>>>()
    .mockRejectedValueOnce(new Error("test failure"))
    .mockResolvedValue(() => <p>Runs view</p>);
  const Sheet = lazyChunk(load, { label: "Runs", Shell: RunsShell });
  const first = await mount(<Sheet close={() => undefined} />);
  expect(first.host.querySelector('[role="status"]')?.textContent).toBe("Runs did not load.");
  first.unmount();

  const second = await mount(<Sheet close={() => undefined} />);
  expect(load).toHaveBeenCalledTimes(2);
  expect(second.host.textContent).toBe("Runs view");
});

it("retries from the failed frame without closing or remounting the sheet view", async () => {
  const close = vi.fn(), didMount = vi.fn();
  let resolve!: (component: ComponentType<Props>) => void;
  const load = vi.fn<() => Promise<ComponentType<Props>>>()
    .mockRejectedValueOnce(new Error("test failure"))
    .mockRejectedValueOnce(new Error("test failure"))
    .mockRejectedValueOnce(new Error("test failure"))
    .mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  // Try again comes with the last attempt's failure; the sheet tries the two before it again by itself.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const Sheet = lazyChunk(load, { label: "Runs", Shell: RunsShell });
  const { host } = await mount(<Sheet close={close} />);
  try {
    for (let attempt = 2; attempt <= 3; attempt++) await act(async () => { vi.advanceTimersByTime(2_000); });
  } finally { vi.useRealTimers(); }
  const frame = host.querySelector('[role="dialog"]')!;
  expect(frame.getAttribute("aria-busy")).toBe("false");
  await act(async () => { frame.querySelector<HTMLButtonElement>('[data-testid="runs-close"]')!.click(); });
  expect(close).toHaveBeenCalledTimes(1);

  const retry = frame.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');
  expect(retry?.textContent).toBe("Try again");
  await act(async () => { retry!.focus(); retry!.click(); });
  expect(close).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(4);
  expect(host.querySelector('[role="dialog"]')).toBe(frame);
  expect(frame.getAttribute("aria-busy")).toBe("true");
  expect(frame.querySelector('[role="status"]')?.textContent).toBe("Loading runs…");

  const Loaded = (): ReactElement => { useEffect(() => { didMount(); }, []); return <p>Runs view</p>; };
  await act(async () => { resolve(Loaded); });
  expect(host.textContent).toBe("Runs view");
  expect(didMount).toHaveBeenCalledTimes(1);
});
