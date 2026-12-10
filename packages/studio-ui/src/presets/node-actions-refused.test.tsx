// @vitest-environment jsdom
// A map card's Code for a caller whose list (info.caller.may) refuses reading an agent's code: off in the one refused-control
// look, its reason in words on its own line (the gear still beside Code), never beside
// the chip in one unbreakable line that runs off the card and over the edge line. The chips sit under the card, clear of its
// border, and the reason is the card's own last line, clear of the edges leaving the card. Deterministic component
// rendering and stylesheet reading; not browser evidence.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioGraphNode } from "@omega/studio-protocol/client";
import { NodeActionsScope, NodeCardActions } from "./NodeActions.js";

const h = vi.hoisted(() => ({ may: [] as readonly string[] }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = () => ({ connection: { info: { caller: { name: "Vera", kind: "user", may: h.may } } }, epoch: 1, gate: { kind: "ready" } });
  return { useConnection: value, useOptionalConnection: value };
});

const node: StudioGraphNode = { id: "draft", localId: "draft", parentId: null, depth: 0, kind: "agent", label: "Draft", description: null, config: null, fingerprint: "f", subgraph: null } as StudioGraphNode;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });
async function show(may: readonly string[]): Promise<HTMLElement> {
  h.may = may;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<NodeActionsScope value={{ settings: () => undefined, hasSettings: () => true, code: () => undefined }}>
    <NodeCardActions node={node} selected />
  </NodeActionsScope>));
  return host;
}
/** Every rule's selectors and declarations in a stylesheet, comments dropped (enough for these flat rules). */
function rules(file: string): { selector: string; body: string }[] {
  const css = readFileSync(new URL(file, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1]!.trim(), body: match[2]! }));
}

describe("a refused Code on a map card", () => {
  it("is off and marked, its reason on its own line under it in the control's column, the gear still a sibling of that column", async () => {
    const page = await show([]);
    const code = page.querySelector<HTMLButtonElement>('[data-testid="node-code"]')!;
    expect(code.disabled).toBe(true);
    expect(code.hasAttribute("data-refused")).toBe(true);
    expect(code.title).toBe("Only the server operator can open an agent's code");
    const column = code.parentElement!;
    expect(column.classList.contains("refused-control")).toBe(true);
    expect(column.parentElement!.classList.contains("node-actions")).toBe(true);
    // The reason is the card's own line, after the chips' row (which floats under the card), not inside that row.
    const note = column.parentElement!.nextElementSibling;
    expect(note?.classList.contains("refused-note")).toBe(true);
    expect(note?.classList.contains("node-code-refused")).toBe(true);
    expect(note?.textContent).toBe("Only the server operator can open an agent's code");
    // Not a direct child of the row, so the old beside-it, nowrap rule (.node-actions > .refused-note) does not reach it.
    expect(page.querySelector(".node-actions > .refused-note")).toBeNull();
    expect(column.nextElementSibling?.getAttribute("data-testid")).toBe("node-gear-open");
  });

  it("an allowed Code has no reason and is live", async () => {
    const page = await show(["source:read"]);
    expect(page.querySelector<HTMLButtonElement>('[data-testid="node-code"]')!.disabled).toBe(false);
    expect(page.querySelector(".refused-note")).toBeNull();
  });

  it("the stylesheet draws it in the refused look and wraps the reason, never nowrap", () => {
    const all = rules("./presets.css");
    const ruleFor = (selector: string) => all.filter((rule) => rule.selector.split(",").map((part) => part.trim()).includes(selector)).map((rule) => rule.body).join(";");
    expect(ruleFor(".node-action:disabled")).toMatch(/cursor:\s*not-allowed/);
    expect(ruleFor(".node-action:disabled")).toMatch(/color:\s*var\(--muted\)/);
    expect(ruleFor(".node-action:disabled:hover::before")).toMatch(/border-color:\s*var\(--border\)/);
    expect(ruleFor(".node-actions > .refused-control")).toMatch(/flex-direction:\s*column/);
    const line = ruleFor(".map-card > .node-code-refused");
    expect(line).toMatch(/white-space:\s*normal/);
    expect(line).not.toMatch(/position:\s*absolute/);
  });

  it("the chips sit under the card, clear of its border, and the reason is the card's own line, clear of the edges leaving it", () => {
    const all = rules("./presets.css");
    const blocks = (selector: string) => all.filter((rule) => rule.selector.split(",").map((part) => part.trim()).includes(selector)).map((rule) => rule.body);
    // Every placement of the chips' row (wide and phone): its top under the card's bottom edge, never a negative bottom across it.
    const row = blocks(".map-card .node-actions");
    expect(row.length).toBeGreaterThanOrEqual(2);
    for (const body of row) {
      expect(body).not.toMatch(/bottom:\s*-/);
      const top = /top:\s*(?:100%|calc\(100%\s*([+-])\s*(\d+)px\))/.exec(body);
      expect(top, body).not.toBeNull();
      // A row drawn up over the card's foot (the phone's 52 target) keeps its chip, drawn 14 down in it, under the border.
      if (top![1] === "-") expect(Number(top![2])).toBeLessThan(14);
    }
    // The reason is in the card's flow, inside its border (the map measures the card with it), never placed under the card where
    // the edges leaving it run.
    for (const body of blocks(".map-card > .node-code-refused")) expect(body).not.toMatch(/position:\s*(absolute|fixed)/);
    expect(all.some((rule) => /refused-control\s*>\s*\.refused-line/.test(rule.selector) && /node-actions/.test(rule.selector)), "no rule places the reason under the card").toBe(false);
  });
});
