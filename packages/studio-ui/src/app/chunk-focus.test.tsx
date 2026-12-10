// @vitest-environment jsdom
// Focus across a chunk's arrival. A drawer's shell is replaced by the loaded drawer when its chunk is in: focus that was
// in the shell goes to the loaded drawer's Close, and a drawer that did not have focus does not take it. The Thread state
// history and Edit state drawers are chunks of their own too: while one is held, or when it does not load, it shows its
// frame, title, a line and a Close that has focus, and Escape closes it.
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lazyChunk } from "./lazy-chunk.js";
import type { DrawerProps } from "./registry.js";
import { KeyedStoreShell } from "../memory/memory-frame.js";
import { KeyedStoreFrame } from "../memory/memory-frame.js";
import { threadHistoryDrawer } from "../threads/thread-history-menu.js";
import { editStateDrawer } from "../run-options/edit-state-menu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: (() => void)[] = [];
afterEach(() => { for (const unmount of mounted.splice(0)) unmount(); document.body.innerHTML = ""; });
async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  mounted.push(() => { act(() => root.unmount()); host.remove(); });
  return host;
}

/** The loaded Keyed store drawer, reduced to its frame: what matters here is that it is a new frame. */
const LoadedKeyedStore = ({ close }: { readonly close: () => void }): ReactElement =>
  <KeyedStoreFrame close={close} busy><p data-testid="loaded">loaded</p></KeyedStoreFrame>;

function held() {
  let resolve: (component: (props: { readonly close: () => void }) => ReactElement) => void = () => undefined;
  const Drawer = lazyChunk<{ readonly close: () => void }>(() => new Promise((done) => { resolve = done; }), { label: "Keyed store", Shell: KeyedStoreShell });
  return { Drawer, arrive: async () => { await act(async () => { resolve(LoadedKeyedStore); await Promise.resolve(); }); } };
}

describe("a drawer's shell and the loaded drawer", () => {
  it("hands focus in the shell to the loaded drawer's Close", async () => {
    const { Drawer, arrive } = held();
    const host = await mount(<Drawer close={() => undefined} />);
    const shellClose = host.querySelector<HTMLButtonElement>('[aria-label="Close keyed store"]')!;
    shellClose.focus();
    expect(document.activeElement).toBe(shellClose);
    await arrive();
    expect(host.querySelector('[data-testid="loaded"]')).not.toBeNull();
    const loadedClose = host.querySelector<HTMLButtonElement>('[aria-label="Close keyed store"]')!;
    expect(loadedClose).not.toBe(shellClose);
    expect(document.activeElement).toBe(loadedClose);
  });

  it("leaves focus where it is when the shell did not have it", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    const { Drawer, arrive } = held();
    const host = await mount(<Drawer close={() => undefined} />);
    await arrive();
    expect(host.querySelector('[data-testid="loaded"]')).not.toBeNull();
    expect(document.activeElement).toBe(outside);
  });
});

const CASES = [
  { name: "Thread state history", registration: threadHistoryDrawer, loading: "Loading thread state history…" },
  { name: "Edit state", registration: editStateDrawer, loading: "Loading edit state…" }
] as const;
type Shell = (props: DrawerProps & { readonly failed: boolean }) => ReactElement;
const shellOf = (registration: (typeof CASES)[number]["registration"]): Shell => {
  const shell = (registration.Drawer as { readonly shell?: { readonly label: string; readonly Shell: Shell } }).shell;
  expect(shell?.label).toBe(registration.label);
  return shell!.Shell;
};
const props = (close: () => void): DrawerProps => ({ runId: "run-1", entryId: "support-agent", close } as unknown as DrawerProps);

describe.each(CASES)("the $name chunk's shell", (item) => {
  it("is a modal drawer with its title, a loading line, and its Close focused", async () => {
    const Shell = shellOf(item.registration);
    const host = await mount(<Shell {...props(() => undefined)} failed={false} />);
    const frame = host.querySelector("aside.drawer[role=dialog]");
    expect(frame?.getAttribute("aria-modal")).toBe("true");
    expect(frame?.getAttribute("aria-label")).toBe(item.name);
    expect(frame?.getAttribute("aria-busy")).toBe("true");
    expect(host.querySelector("h2.panel-title")?.textContent).toBe(item.name);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(item.loading);
    expect(document.activeElement).toBe(host.querySelector("button"));
  });

  it("closes from its Close and from Escape", async () => {
    const close = vi.fn();
    const Shell = shellOf(item.registration);
    const host = await mount(<Shell {...props(close)} failed={false} />);
    await act(async () => { host.querySelector("button")!.click(); });
    expect(close).toHaveBeenCalledTimes(1);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("says when the chunk did not load, with its Close", async () => {
    const close = vi.fn();
    const Shell = shellOf(item.registration);
    const host = await mount(<Shell {...props(close)} failed />);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`${item.name} did not load.`);
    expect(host.querySelector("aside.drawer")?.getAttribute("aria-busy")).toBe("false");
    await act(async () => { host.querySelector("button")!.click(); });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
