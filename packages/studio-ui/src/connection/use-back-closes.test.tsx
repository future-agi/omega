// @vitest-environment jsdom
// Browser Back closes an open overlay (the caller popover at any width, the phone's ☰ menu) instead of leaving the page, and the
// overlay's own history entry comes back off when it closes any other way, so opening and closing it adds nothing to history. A link's
// navigation is never undone by a late step back; framed by a host nothing is added. Deterministic jsdom history; not browser
// evidence (that is e2e/caller-back-closes.spec.ts).
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backClosesEntry, BACK_CLOSES_KEY, useBackCloses } from "./use-back-closes.js";

const framed = vi.hoisted(() => ({ value: false }));
vi.mock("./embed.js", () => ({ isEmbedded: () => framed.value }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
let leaveRef: ((then: () => void) => void) | undefined;

function Overlay(): ReactElement {
  const [open, setOpen] = useState(false);
  leaveRef = useBackCloses(open, () => setOpen(false));
  return <div>
    <button type="button" data-testid="toggle" onClick={() => setOpen(!open)}>Menu</button>
    {open && <div data-testid="overlay" onClick={() => setOpen(false)}>
      <a href="#/projects" data-testid="link">Projects</a>
      <button type="button" data-testid="close">Close</button>
    </div>}
  </div>;
}

const find = (testid: string) => host!.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const settle = (ms = 30) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const overlayEntry = () => Object.hasOwn((window.history.state ?? {}) as object, BACK_CLOSES_KEY);
async function render(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Overlay />));
}
async function open(): Promise<void> {
  await act(async () => { find("toggle")!.click(); });
  expect(find("overlay")).not.toBeNull();
  await vi.waitFor(() => expect(overlayEntry()).toBe(true));
}

beforeEach(() => { framed.value = false; window.history.replaceState(null, "", "#/runs"); });
afterEach(async () => {
  act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; leaveRef = undefined; vi.restoreAllMocks();
  await settle(450);
});

describe("browser Back with an overlay open", () => {
  it("closes the overlay at any width and leaves the page on its own address", async () => {
    await render();
    const length = window.history.length;
    await open();
    expect(window.history.length).toBe(length + 1);
    await act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 50)); });
    await vi.waitFor(() => expect(find("overlay")).toBeNull());
    expect(window.location.hash).toBe("#/runs");
    expect(overlayEntry()).toBe(false);
  });

  it("closing it another way takes its entry back off, and opening and closing again and again adds no entry", async () => {
    await render();
    const length = window.history.length;
    for (let time = 0; time < 3; time += 1) {
      await open();
      await act(async () => { find("close")!.click(); });
      expect(find("overlay")).toBeNull();
      await vi.waitFor(() => expect(overlayEntry()).toBe(false));
      await settle();
      expect(window.location.hash).toBe("#/runs");
    }
    // The last entry an overlay added is a forward entry now, the next push replaces it: never more than one over where it began.
    expect(window.history.length).toBeLessThanOrEqual(length + 1);
    await open();
    expect(window.history.length).toBeLessThanOrEqual(length + 1);
  });

  it("a reopen right after a close is not closed by that close's step back", async () => {
    await render();
    await open();
    await act(async () => { find("close")!.click(); });
    await act(async () => { find("toggle")!.click(); });
    await settle(100);
    expect(find("overlay")).not.toBeNull();
    expect(overlayEntry()).toBe(true);
    await act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 50)); });
    await vi.waitFor(() => expect(find("overlay")).toBeNull());
    expect(window.location.hash).toBe("#/runs");
  });

  it("a link chosen in it closes it without stepping back, so the link's navigation stands", async () => {
    await render();
    await open();
    const back = vi.spyOn(window.history, "back");
    await act(async () => { find("link")!.click(); });
    await settle(60);
    expect(find("overlay")).toBeNull();
    expect(back).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("#/projects");
    expect(overlayEntry()).toBe(false);
  });

  it("Escape-style closes keep stepping back after a link was pressed and the overlay stayed open", async () => {
    await render();
    await open();
    find("link")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await settle();
    await act(async () => { find("close")!.click(); });
    await vi.waitFor(() => expect(overlayEntry()).toBe(false));
    await settle();
    expect(window.location.hash).toBe("#/runs");
  });

  it("framed by a host it adds no history entry", async () => {
    framed.value = true;
    await render();
    const length = window.history.length;
    await act(async () => { find("toggle")!.click(); });
    await settle();
    expect(find("overlay")).not.toBeNull();
    expect(overlayEntry()).toBe(false);
    expect(window.history.length).toBe(length);
  });

  it("leave runs its follow-up only once the overlay's entry is off, and at once with none", async () => {
    await render();
    const before: boolean[] = [];
    leaveRef!(() => before.push(overlayEntry()));
    expect(before).toEqual([false]);
    await open();
    const after: boolean[] = [];
    act(() => leaveRef!(() => after.push(overlayEntry())));
    await vi.waitFor(() => expect(after).toHaveLength(1));
    expect(after).toEqual([false]);
  });

  it("knows its own entry only by its own mark", () => {
    window.history.replaceState({ [BACK_CLOSES_KEY]: "a" }, "");
    expect(backClosesEntry("a")).toBe(true);
    expect(backClosesEntry("b")).toBe(false);
    expect(backClosesEntry(undefined)).toBe(false);
    window.history.replaceState(null, "");
  });
});
