// @vitest-environment jsdom
// The Runs, Evaluators, Memory and Keyed store views are chunks of their own. While one is held, its shell is the view's
// own first frame: the same frame, header, Close, first controls and loading line, from the same components, so the view
// opens where its shell is and nothing moves when it arrives. The shell's Close and Escape close, as the view's do; a
// chunk that does not load says so in the loading line's place.
import { act, type ComponentType, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EvaluatorsSheet as EvaluatorsChunk } from "../evaluators/evaluators-menu.js";
import { EvaluatorsSheet } from "../evaluators/EvaluatorsSheet.js";
import { KeyedStoreSheet as KeyedStoreChunk, memoryDrawer } from "../memory/memory-menu.js";
import { KeyedStoreSheet } from "../memory/KeyedStoreSheet.js";
import { MemoryDrawer } from "../memory/MemoryDrawer.js";
import { RunsSheet as RunsChunk } from "../runs/runs-menu.js";
import { RunsSheet } from "../runs/RunsSheet.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Every read stays in flight, so a view stays in its first frame.
const connection = { call: () => new Promise<never>(() => undefined), info: undefined };
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));

type Shelled = { readonly shell?: { readonly label: string; readonly Shell: ComponentType<Record<string, unknown> & { readonly failed: boolean }> } };
interface Case {
  readonly name: string;
  readonly chunk: Shelled;
  readonly View: ComponentType<Record<string, unknown>>;
  readonly props: Record<string, unknown>;
  readonly frame: string;
  readonly title: string;
  readonly loading: string;
  readonly close: string;
}
const CASES: readonly Case[] = [
  { name: "Runs", chunk: RunsChunk as unknown as Shelled, View: RunsSheet as unknown as ComponentType<Record<string, unknown>>, props: {}, frame: ".sheet.preset-sheet.runs-sheet", title: "h2.sheet-title", loading: "Loading runs…", close: '[data-testid="runs-close"]' },
  { name: "Evaluators", chunk: EvaluatorsChunk as unknown as Shelled, View: EvaluatorsSheet as unknown as ComponentType<Record<string, unknown>>, props: { entryId: "support-agent" }, frame: ".sheet.preset-sheet.evaluators-sheet", title: "h2.sheet-title", loading: "Loading evaluators…", close: '[data-testid="evaluators-close"]' },
  { name: "Memory", chunk: memoryDrawer.Drawer as unknown as Shelled, View: MemoryDrawer as unknown as ComponentType<Record<string, unknown>>, props: { runId: "run-1", entryId: "support-agent" }, frame: "aside.drawer.memory-drawer", title: "h2.panel-title", loading: "Reading memories…", close: '[aria-label="Close memory"]' },
  { name: "Keyed store", chunk: KeyedStoreChunk as unknown as Shelled, View: KeyedStoreSheet as unknown as ComponentType<Record<string, unknown>>, props: {}, frame: "aside.drawer.memory-drawer", title: "h2.panel-title", loading: "Reading the keyed store…", close: '[aria-label="Close keyed store"]' }
];

const mounted: (() => void)[] = [];
afterEach(() => { for (const unmount of mounted.splice(0)) unmount(); });
async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  mounted.push(() => { act(() => root.unmount()); host.remove(); });
  return host;
}
const shellOf = (item: Case) => {
  const shell = item.chunk.shell;
  expect(shell, `${item.name} carries a shell`).toBeDefined();
  return shell!;
};
// The shell's controls are disabled while the view loads; otherwise it is the view's markup, attribute for attribute.
const enabled = (html: string) => html.replaceAll(' disabled=""', "");

describe.each(CASES)("the $name chunk's loading shell", (item) => {
  it("is the view's first frame: the same frame, header, Close, first controls and loading line", async () => {
    const close = vi.fn();
    const shell = await mount(<>{(() => { const { Shell } = shellOf(item); return <Shell {...item.props} close={close} failed={false} />; })()}</>);
    const view = await mount(<item.View {...item.props} close={close} />);
    expect(view.querySelector(item.frame), `${item.name} view frame`).not.toBeNull();
    expect(shell.querySelector(item.frame), `${item.name} shell frame`).not.toBeNull();
    expect(enabled(shell.innerHTML)).toBe(enabled(view.innerHTML));
    // The only difference: the shell's controls are disabled and the view's are not.
    expect([...shell.querySelectorAll("button, select, input")].filter((control) => control.matches(":disabled")).map((control) => control.outerHTML))
      .toEqual([...shell.querySelectorAll("select, input, .runs-filters button")].map((control) => control.outerHTML));
    expect([...view.querySelectorAll("button, select, input")].filter((control) => control.matches(":disabled"))).toEqual([]);
    if (item.name === "Runs") expect(shell.querySelector<HTMLSelectElement>('[data-testid="runs-status"]')?.disabled).toBe(true);
  });

  it("says the view's own loading words, marks the frame busy and puts the title where the view does", async () => {
    const { Shell } = shellOf(item);
    const host = await mount(<Shell {...item.props} close={() => undefined} failed={false} />);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(item.loading);
    expect(host.querySelector(item.frame)?.getAttribute("aria-busy")).toBe("true");
    expect(host.querySelector(item.title)?.textContent).toBe(item.name);
    if (item.title === "h2.sheet-title") expect(document.activeElement).toBe(host.querySelector(item.title));
  });

  it("has a Close that closes, and Escape closes it as it closes the view", async () => {
    const close = vi.fn();
    const { Shell } = shellOf(item);
    const host = await mount(<Shell {...item.props} close={close} failed={false} />);
    await act(async () => { (host.querySelector(item.close) as HTMLButtonElement).click(); });
    expect(close).toHaveBeenCalledTimes(1);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("says when the chunk did not load, in the loading line's place, with its Close", async () => {
    const close = vi.fn();
    const { Shell } = shellOf(item);
    const host = await mount(<Shell {...item.props} close={close} failed />);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`${item.name} did not load.`);
    expect(host.querySelector(item.frame)?.getAttribute("aria-busy")).toBe("false");
    await act(async () => { (host.querySelector(item.close) as HTMLButtonElement).click(); });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
