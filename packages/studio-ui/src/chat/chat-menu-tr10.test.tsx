// @vitest-environment jsdom
// Tree round 10 (g3): the ⋯ menus' "Subagents · 1 running" item stays on one line, in Chat's ⋯ (ChatMenu.tsx) and in the
// entry view's turn ⋯ (TurnMenu.tsx, whose label comes from subagentsMenuLabel). jsdom does not lay out, so these tests
// assert the class on the item and that the page's stylesheets give it white-space: nowrap; the menu widens to its label
// (it is positioned from its ⋯, so it takes its content's min width) and caps its width at the window's.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ChatMenu } from "./ChatMenu.js";
import { TurnMenu } from "../story/TurnMenu.js";
import { subagentsMenuItem, subagentsMenuLabel } from "../subagents/subagents-menu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const css = (file: string) => readFileSync(`${process.cwd()}/src/${file}`, "utf8");

let root: Root | undefined;
let host: HTMLElement | undefined;
let sheet: HTMLStyleElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); sheet?.remove(); root = undefined; host = undefined; sheet = undefined;
});
async function mount(element: React.ReactElement): Promise<HTMLElement> {
  sheet = document.createElement("style");
  sheet.textContent = ["threads/threads.css", "story/story.css", "chat/chat.css"].map(css).join("\n");
  document.head.append(sheet);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  return host;
}

describe("TR10 FIX 8: the Subagents item of the ⋯ menus stays on one line", () => {
  it("TR10-CHAT-MENU-NOWRAP gives Chat's Subagents item the no-wrap class, and chat.css keeps it on one line", async () => {
    const page = await mount(<ChatMenu showTools={false} toggleTools={() => undefined} onSubagents={() => undefined} subagentsRunning={1} />);
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!.click(); });
    const item = page.querySelector<HTMLElement>('[data-testid="chat-subagents"]')!;
    expect(item.textContent).toContain("Subagents · 1 running");
    expect(item.classList.contains("menu-item-nowrap")).toBe(true);
    expect(css("chat/chat.css")).toMatch(/\.menu-item-nowrap[^{]*\{[^}]*white-space:\s*nowrap/);
    expect(getComputedStyle(item).whiteSpace).toBe("nowrap");
  });

  it("TR10-CHAT-MENU-FITS lets Chat's menu widen to the label and caps it at the window's width at 390", () => {
    const rule = /\.chat-menu \.menu\s*\{([^}]*)\}/.exec(css("chat/chat.css"))?.[1] ?? "";
    expect(rule).toMatch(/max-width:\s*calc\(100vw - \d+px\)/);
    expect(rule).toMatch(/min-width:\s*\d+px/);
  });

  it("TR10-TURN-MENU-NOWRAP keeps the entry view's turn ⋯ Subagents item on one line", async () => {
    const action = { id: subagentsMenuItem.id, label: subagentsMenuLabel(1), key: "Alt+S", group: "turn" as const, select: () => undefined };
    const page = await mount(<TurnMenu answer="" link="" level="steps" setLevel={() => undefined} runId="run_1" actions={[action]} />);
    await act(async () => { page.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click(); });
    const item = page.querySelector<HTMLElement>('[data-testid="turn-action-subagents"]')!;
    expect(item.textContent).toContain("Subagents · 1 running");
    expect(css("chat/chat.css")).toMatch(/\.turn-menu-item\[data-testid="turn-action-subagents"\][^{]*\{[^}]*white-space:\s*nowrap|\.turn-menu-item\[data-testid="turn-action-subagents"\],[^{]*\{[^}]*white-space:\s*nowrap/);
    expect(getComputedStyle(item).whiteSpace).toBe("nowrap");
  });
});
