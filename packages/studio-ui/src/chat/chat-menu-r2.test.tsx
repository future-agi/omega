// @vitest-environment jsdom
// The ⋯ beside Chat | Graph is the run's menu: with a reply shown it offers Subagents first, then Show tool calls. It is a
// WAI-ARIA menu button: opening it focuses the first item, the arrows move and wrap, Home and End go to the ends, Esc
// closes it with focus back on ⋯, and choosing an item gives focus back to ⋯ before it acts.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ChatMenu } from "./ChatMenu.js";

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

async function mount(onSubagents: (() => void) | undefined): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<ChatMenu showTools={false} toggleTools={() => undefined} onSubagents={onSubagents} />); });
}
const trigger = () => host!.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!;
const items = () => [...host!.querySelectorAll<HTMLElement>('[role="menu"] [role^="menuitem"]')];
const key = async (target: Element, name: string) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
};

describe("the chat's ⋯ menu", () => {
  it("offers Subagents first while a reply is shown, and opens the drawer with focus back on ⋯", async () => {
    let focused: Element | null = null;
    await mount(() => { focused = document.activeElement; });
    await act(async () => { trigger().click(); });
    expect(items().map((item) => item.textContent)).toEqual(["Subagents Alt+S", "Show tool calls"]);
    expect(items()[0]!.getAttribute("aria-keyshortcuts")).toBe("Alt+S");
    expect(items()[0]!.getAttribute("data-testid")).toBe("chat-subagents");
    expect(document.activeElement).toBe(items()[0]);
    await act(async () => { items()[0]!.click(); });
    expect(focused).toBe(trigger());
    expect(items()).toHaveLength(0);
  });

  it("has no Subagents item before a reply is shown", async () => {
    await mount(undefined);
    await act(async () => { trigger().click(); });
    expect(items().map((item) => item.textContent)).toEqual(["Show tool calls"]);
  });

  it("moves with the arrows, Home and End, and Esc gives focus back to ⋯", async () => {
    await mount(() => undefined);
    trigger().focus();
    await key(trigger(), "ArrowDown");
    const [first, second] = items();
    expect(document.activeElement).toBe(first);
    await key(first!, "ArrowDown");
    expect(document.activeElement).toBe(second);
    await key(second!, "ArrowDown");
    expect(document.activeElement).toBe(first);
    await key(first!, "End");
    expect(document.activeElement).toBe(second);
    await key(second!, "Home");
    expect(document.activeElement).toBe(first);
    await key(first!, "ArrowUp");
    expect(document.activeElement).toBe(second);
    await key(second!, "Escape");
    expect(items()).toHaveLength(0);
    expect(document.activeElement).toBe(trigger());
  });
});
