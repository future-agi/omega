// @vitest-environment jsdom
// A turn's ⋯ is a WAI-ARIA menu button: opening it (by keyboard too) focuses its first item; ArrowDown and ArrowUp move
// between items and wrap, Home and End go to the ends, Esc closes it and gives focus back to ⋯, and choosing an item
// gives focus back to ⋯ before the item acts (so a drawer it opens can return focus there). Subagents is the menu's
// first item, where it is seen without a scroll.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { TurnMenu } from "./TurnMenu.js";
import type { TurnAction } from "./turn-actions.js";

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

const chosen: string[] = [];
const action = (id: string, label: string, group: "turn" | "agent" = "turn"): TurnAction => ({ id, label, group, select: () => { chosen.push(id); } });
const ACTIONS: readonly TurnAction[] = [
  action("audit", "Run record"), action("trace", "Timing"), action("memory", "Memory"), action("events", "Events"),
  action("subagents", "Subagents"), action("run-settings", "Run settings", "agent")
];

async function mount(onlyActions = false): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<TurnMenu answer="Done" link="#/t/thread_1?run=run_1" level="answers" setLevel={() => undefined} runId="run_1" actions={ACTIONS} onlyActions={onlyActions} />);
  });
  return host;
}
const trigger = () => host!.querySelector<HTMLButtonElement>('[data-testid="turn-menu"]')!;
const items = () => [...host!.querySelectorAll<HTMLElement>('[role="menu"] [role^="menuitem"]')];
const key = async (target: Element, name: string) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
};

describe("a turn's ⋯ menu", () => {
  it("puts Subagents first", async () => {
    await mount();
    await act(async () => { trigger().click(); });
    expect(items()[0]!.getAttribute("data-testid")).toBe("turn-action-subagents");
    expect(items()[0]!.textContent).toBe("Subagents");
    // Every other item keeps its place after it.
    expect(items().map((item) => item.getAttribute("data-testid")).slice(1, 3)).toEqual(["turn-copy-answer", "turn-copy-link"]);
  });

  it("puts Subagents first in a running turn's menu too", async () => {
    await mount(true);
    await act(async () => { trigger().click(); });
    expect(items()[0]!.getAttribute("data-testid")).toBe("turn-action-subagents");
  });

  it("opens from the keyboard on its first item, and ArrowDown and ArrowUp move and wrap", async () => {
    await mount();
    trigger().focus();
    await key(trigger(), "ArrowDown");
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    const list = items();
    expect(document.activeElement).toBe(list[0]);
    await key(list[0]!, "ArrowDown");
    expect(document.activeElement).toBe(list[1]);
    await key(list[1]!, "ArrowUp");
    await key(list[0]!, "ArrowUp");
    expect(document.activeElement).toBe(list.at(-1));
    await key(list.at(-1)!, "ArrowDown");
    expect(document.activeElement).toBe(list[0]);
  });

  it("ArrowUp on ⋯ opens on the last item; Home and End go to the ends", async () => {
    await mount();
    trigger().focus();
    await key(trigger(), "ArrowUp");
    const list = items();
    expect(document.activeElement).toBe(list.at(-1));
    await key(list.at(-1)!, "Home");
    expect(document.activeElement).toBe(list[0]);
    await key(list[0]!, "End");
    expect(document.activeElement).toBe(list.at(-1));
  });

  it("a click that opens it focuses the first item", async () => {
    await mount();
    await act(async () => { trigger().click(); });
    expect(document.activeElement).toBe(items()[0]);
  });

  it("Esc closes it and gives focus back to ⋯", async () => {
    await mount();
    trigger().focus();
    await key(trigger(), "ArrowDown");
    await key(items()[1]!, "Escape");
    expect(items()).toHaveLength(0);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger());
  });

  it("choosing an item closes it with focus on ⋯ before the item acts", async () => {
    await mount();
    chosen.length = 0;
    let focusedWhenChosen: Element | null = null;
    const watch = ACTIONS.map((item) => item.id === "subagents" ? { ...item, select: () => { focusedWhenChosen = document.activeElement; chosen.push(item.id); } } : item);
    await act(async () => {
      root!.render(<TurnMenu answer="Done" link="#/t/thread_1?run=run_1" level="answers" setLevel={() => undefined} runId="run_1" actions={watch} />);
    });
    await act(async () => { trigger().click(); });
    await act(async () => { items()[0]!.click(); });
    expect(chosen).toEqual(["subagents"]);
    expect(focusedWhenChosen).toBe(trigger());
    expect(items()).toHaveLength(0);
  });
});
