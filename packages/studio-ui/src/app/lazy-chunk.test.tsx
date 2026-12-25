// @vitest-environment jsdom
// A sheet whose code is its own chunk: nothing until the chunk is in, then the sheet, and from then on the sheet at once;
// a chunk that does not load shows nothing and throws nothing; with a shell, the shell while it is held and when it does
// not load. The Runs, Memory, Keyed store and Evaluators drawers come from their registrations as such chunks.
import { act, useEffect, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { lazyChunk } from "./lazy-chunk.js";
import { EvaluatorsSheet, evaluatorsDrawer, evaluatorsMenuItem } from "../evaluators/evaluators-menu.js";
import { KeyedStoreSheet, keyedStoreDrawer, keyedStoreMenuItem, memoryDrawer, memoryMenuItem } from "../memory/memory-menu.js";
import { RunsSheet } from "../runs/runs-menu.js";
import { EvaluatorsShell } from "../evaluators/evaluators-frame.js";
import { KeyedStoreShell, MemoryShell } from "../memory/memory-frame.js";
import { RunsShell } from "../runs/runs-frame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A view's loading shell: its frame, title and line, and a Close when it did not load. */
function TestShell({ title, close, failed }: { readonly title: string; readonly close?: () => void; readonly failed: boolean }): ReactElement {
  return <div role="dialog" aria-label={title} aria-busy={!failed}><h2 className="sheet-title">{title}</h2>
    <p role="status">{failed ? `${title} did not load.` : `Loading ${title.toLowerCase()}…`}</p>
    {close !== undefined && <button type="button" onClick={close}>Close</button>}</div>;
}

async function mount(element: ReactElement): Promise<{ readonly host: HTMLElement; readonly rerender: (next: ReactElement) => Promise<void>; readonly unmount: () => void }> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  return { host, rerender: async (next) => { await act(async () => { root.render(next); }); }, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

describe("a component loaded as its own chunk", () => {
  it("renders nothing until the chunk loads, then the component with its props, and at once on later renders", async () => {
    let resolve: (component: (props: { readonly label: string }) => ReactElement) => void = () => undefined;
    const Sheet = lazyChunk<{ readonly label: string }>(() => new Promise((done) => { resolve = done; }));
    const view = await mount(<Sheet label="first" />);
    expect(view.host.innerHTML).toBe("");
    await act(async () => { resolve(({ label }) => <p className="sheet">{label}</p>); await Promise.resolve(); });
    expect(view.host.innerHTML).toBe('<p class="sheet">first</p>');
    await view.rerender(<Sheet label="second" />);
    expect(view.host.innerHTML).toBe('<p class="sheet">second</p>');
    view.unmount();
    const again = await mount(<Sheet label="third" />);
    expect(again.host.innerHTML).toBe('<p class="sheet">third</p>');
    again.unmount();
  });

  it("asks for a sheet marked whenShown only once it is first opened, not as its module loads", async () => {
    const load = vi.fn(async () => () => <p>the sheet</p>);
    const Sheet = lazyChunk<object>(load, { label: "Sheet", whenShown: true, Shell: ({ failed }) => <TestShell title="Sheet" failed={failed} /> });
    await act(async () => { await Promise.resolve(); });
    expect(load).not.toHaveBeenCalled();
    const view = await mount(<Sheet />);
    await act(async () => { await Promise.resolve(); });
    expect(load).toHaveBeenCalledTimes(1);
    expect(view.host.innerHTML).toBe("<p>the sheet</p>");
    view.unmount();
    const again = await mount(<Sheet />);
    expect(load).toHaveBeenCalledTimes(1);
    again.unmount();
  });

  it("keeps a sheet mounted while its chunk arrives", async () => {
    let resolve: (component: (props: { readonly label: string }) => ReactElement) => void = () => undefined;
    const Sheet = lazyChunk<{ readonly label: string }>(() => new Promise((done) => { resolve = done; }));
    let mounts = 0;
    const Counted = ({ label }: { readonly label: string }): ReactElement => { useEffect(() => { mounts += 1; }, []); return <p>{label}</p>; };
    const view = await mount(<Sheet label="open" />);
    await act(async () => { resolve(Counted); await Promise.resolve(); });
    await view.rerender(<Sheet label="open again" />);
    expect(view.host.innerHTML).toBe("<p>open again</p>");
    expect(mounts).toBe(1);
    view.unmount();
  });

  it("shows nothing when the chunk does not load", async () => {
    const Sheet = lazyChunk<{ readonly label: string }>(() => Promise.reject(new Error("chunk failed")));
    const view = await mount(<Sheet label="first" />);
    await act(async () => { await Promise.resolve(); });
    expect(view.host.innerHTML).toBe("");
    view.unmount();
  });

  it("with a shell, shows the shell with the component's props while the chunk is held, then the component", async () => {
    let resolve: (component: (props: { readonly title: string; readonly close?: () => void }) => ReactElement) => void = () => undefined;
    const Sheet = lazyChunk<{ readonly title: string; readonly close?: () => void }>(() => new Promise((done) => { resolve = done; }), { label: "Runs", Shell: TestShell });
    const view = await mount(<Sheet title="Runs" />);
    const dialog = view.host.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-busy")).toBe("true");
    expect(dialog?.getAttribute("aria-label")).toBe("Runs");
    expect(view.host.querySelector('[role="status"]')?.textContent).toBe("Loading runs…");
    await act(async () => { resolve(({ title }) => <p className="sheet">{title}</p>); await Promise.resolve(); });
    expect(view.host.innerHTML).toBe('<p class="sheet">Runs</p>');
    view.unmount();
  });

  it("with a shell, a chunk that does not load shows the shell as failed and its Close closes", async () => {
    let closed = 0;
    const Sheet = lazyChunk<{ readonly title: string; readonly close: () => void }>(() => Promise.reject(new Error("chunk failed")), { label: "Evaluators", Shell: TestShell });
    const view = await mount(<Sheet title="Evaluators" close={() => { closed += 1; }} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(view.host.querySelector('[role="status"]')?.textContent).toBe("Evaluators did not load.");
    expect(view.host.querySelector('[role="dialog"]')?.getAttribute("aria-busy")).toBe("false");
    await act(async () => { (view.host.querySelector("button") as HTMLButtonElement).click(); });
    expect(closed).toBe(1);
    view.unmount();
  });

  it("the Runs, Evaluators, Memory and Keyed store chunks carry their own loading shell", () => {
    // These chunks start loading when their menu module is imported (Runs, a sheet of Home's, when it is first opened);
    // the shell each one shows while it is held is read from the chunk itself.
    const chunks = [RunsSheet, EvaluatorsSheet, memoryDrawer.Drawer, KeyedStoreSheet] as const;
    expect(chunks.map((chunk) => (chunk as { readonly shell?: unknown }).shell)).toEqual([
      { label: "Runs", whenShown: true, Shell: RunsShell }, { label: "Evaluators", Shell: EvaluatorsShell }, { label: "Memory", Shell: MemoryShell }, { label: "Keyed store", Shell: KeyedStoreShell }
    ]);
  });

  it("keeps the Memory, Keyed store and Evaluators registrations as they were", () => {
    expect([memoryDrawer, keyedStoreDrawer, evaluatorsDrawer].map(({ id, label }) => [id, label])).toEqual([["memory", "Memory"], ["keyed-store", "Keyed store"], ["evaluators", "Evaluators"]]);
    expect([memoryMenuItem, keyedStoreMenuItem, evaluatorsMenuItem].map(({ id, label, viewOnly }) => [id, label, viewOnly])).toEqual([["memory", "Memory", true], ["keyed-store", "Keyed store…", true], ["evaluators", "Evaluators…", true]]);
    expect([memoryMenuItem.available(undefined), keyedStoreMenuItem.available(undefined), evaluatorsMenuItem.available(undefined)]).toEqual([false, true, true]);
  });
});
