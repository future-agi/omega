// @vitest-environment jsdom
// A chunk that does not load says why (offline, the server's answer, a timeout) and which attempt it was, and tries
// again by itself up to the last attempt. After the last attempt one Try again stays, with the cause.
import { act, type ComponentType, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrawerChunkShell, ModalDrawerShell } from "./chunk-frame.js";
import { retryChunk } from "./chunk-reimport.js";
import { lazyChunk, type ChunkShellState } from "./lazy-chunk.js";
import { RunsShell } from "../runs/runs-frame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = { readonly close: () => void };
const cleanups: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => { root.render(element); });
  return host;
}
const settle = () => act(async () => { for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
const served = (reason: string) => Object.assign(new Error("fixture chunk failure"), { reason });

const retryOf = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');
function cause(host: HTMLElement): string | null | undefined {
  const id = retryOf(host)?.getAttribute("aria-describedby");
  // During an automatic attempt there is no Try again to describe, and the note stands alone.
  return id ? host.querySelector(`[id="${id}"]`)?.textContent : retryOf(host) ? null : host.querySelector('[id^="chunk-note-"]')?.textContent ?? null;
}

const frames: readonly { readonly name: string; readonly Shell: ComponentType<Props & ChunkShellState> }[] = [
  { name: "Runs", Shell: RunsShell },
  { name: "Run record", Shell: (props) => <DrawerChunkShell {...props} title="Run record" /> },
  { name: "Edit state", Shell: (props) => <ModalDrawerShell {...props} title="Edit state" /> }
];

describe.each(frames)("the $name chunk", ({ name, Shell }) => {
  it("names the cause and the attempt, tries again by itself, and keeps one Try again after the last attempt", async () => {
    const load = vi.fn<() => Promise<ComponentType<Props>>>().mockRejectedValue(served("The server answered 503."));
    const Sheet = lazyChunk(load, { label: name, Shell });
    await settle();
    expect(load).toHaveBeenCalledTimes(1);

    const host = await mount(<Sheet close={() => undefined} />);
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`${name} did not load.`);
    expect(cause(host)).toBe("The server answered 503. Attempt 2 of 3. Trying again…");

    await wait(2_000);
    expect(load).toHaveBeenCalledTimes(3);
    expect(cause(host)).toBe("The server answered 503. Attempt 3 of 3.");
    expect(host.querySelectorAll('[data-testid="chunk-retry"]')).toHaveLength(1);

    await wait(10_000);
    expect(load).toHaveBeenCalledTimes(3);
    expect(cause(host)).toBe("The server answered 503. Attempt 3 of 3.");

    load.mockRejectedValue(served("The request timed out."));
    await act(async () => { retryOf(host)!.click(); });
    await settle();
    expect(load).toHaveBeenCalledTimes(4);
    expect(cause(host)).toBe("The request timed out. Attempt 1 of 3. Trying again…");
  });
});

it("says the page is offline whatever the request reported", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const load = vi.fn<() => Promise<ComponentType<Props>>>().mockRejectedValue(served("The connection failed."));
  const Sheet = lazyChunk(load, { label: "Runs", Shell: RunsShell });
  await settle();
  const host = await mount(<Sheet close={() => undefined} />);
  await settle();
  expect(cause(host)).toBe("You are offline. Attempt 2 of 3. Trying again…");
});

it("says the request failed when nothing more is known", async () => {
  const load = vi.fn<() => Promise<ComponentType<Props>>>().mockRejectedValue(new Error("fixture chunk failure"));
  const Sheet = lazyChunk(load, { label: "Runs", Shell: RunsShell });
  await settle();
  const host = await mount(<Sheet close={() => undefined} />);
  await settle();
  expect(cause(host)).toBe("The request failed. Attempt 2 of 3. Trying again…");
});

it("stops trying by itself once the sheet is closed", async () => {
  const load = vi.fn<() => Promise<ComponentType<Props>>>().mockRejectedValue(served("The connection failed."));
  const Sheet = lazyChunk(load, { label: "Runs", Shell: RunsShell });
  await settle();
  await mount(<Sheet close={() => undefined} />);
  await settle();
  expect(load).toHaveBeenCalledTimes(2);
  for (const cleanup of cleanups.splice(0)) cleanup();
  await wait(10_000);
  expect(load).toHaveBeenCalledTimes(2);
});

it("offers a reload, and no further attempt, once the server no longer has the file", async () => {
  const gone = Object.assign(new Error("fixture chunk failure"), { reason: "The server answered 404.", gone: true });
  const load = vi.fn<() => Promise<ComponentType<Props>>>().mockRejectedValueOnce(new Error("fixture chunk failure")).mockRejectedValue(gone);
  const Sheet = lazyChunk(load, { label: "Runs", Shell: RunsShell });
  await settle();
  const host = await mount(<Sheet close={() => undefined} />);
  await settle();
  expect(load).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Runs did not load.");
  expect(cause(host)).toBe("Omega was updated after you opened this page, so this part of it is no longer there. Reload the page to open it. A reload clears text you have typed and not sent: copy it first.");
  expect(retryOf(host)?.textContent).toBe("Reload the page");
  await wait(10_000);
  expect(load).toHaveBeenCalledTimes(2);
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  await act(async () => { retryOf(host)!.click(); });
  expect(reload).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledTimes(2);
});

describe("a retried chunk's request", () => {
  const path = "/assets/runssheet-ABCDEFGH.js";
  it("gives up after a time limit and says it timed out", async () => {
    const fetch = vi.fn((_url: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
    });
    vi.stubGlobal("fetch", fetch);
    await expect(retryChunk(path, 1)).rejects.toMatchObject({ reason: "The request timed out." });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("names the server's status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 503, headers: { "content-type": "text/plain" } })));
    await expect(retryChunk(path, 2)).rejects.toMatchObject({ reason: "The server answered 503." });
  });

  it("marks a file the server no longer has", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404, headers: { "content-type": "text/plain" } })));
    await expect(retryChunk(path, 4)).rejects.toMatchObject({ reason: "The server answered 404.", gone: true });
  });

  it("says the connection failed when no answer came", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(retryChunk(path, 3)).rejects.toMatchObject({ reason: "The connection failed." });
  });
});
