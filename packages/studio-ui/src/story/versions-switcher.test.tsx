// The branch switcher keeps the one control shape: one group, two labelled buttons (a 44 px tap target each).
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Turn, TurnVersion } from "./turn-model.js";
import { switcherMove, VersionsSwitcher } from "./VersionsSwitcher.js";

const version = (runId: string, number: number): TurnVersion =>
  ({ runId, number, createdMs: number, relation: number === 1 ? "as-written" : "replay", parentNumber: number === 1 ? undefined : 1 });
const turn = { number: 3, versions: [version("a", 1), version("b", 2), version("c", 3)] } as unknown as Turn;
const render = (at: number) => renderToStaticMarkup(<VersionsSwitcher turn={turn} version={turn.versions[at]!} onPick={() => undefined} />);

describe("the versions switcher", () => {
  it("is one labelled group of two buttons", () => {
    const html = render(1);
    expect(html).toContain('role="group"');
    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html).toContain("Branch 2 of 3");
    expect(html).toContain('aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"');
  });

  it("keeps both arrows and disables the one at an end", () => {
    const first = render(0), last = render(2), middle = render(1);
    for (const html of [first, middle, last]) expect(html.match(/<button/g)).toHaveLength(2);
    expect(first).toMatch(/<button[^>]*disabled=""[^>]*data-testid="version-previous"|<button[^>]*data-testid="version-previous"[^>]*disabled=""/);
    expect(first).not.toMatch(/<button[^>]*data-testid="version-next"[^>]*disabled/);
    expect(last).toMatch(/<button[^>]*data-testid="version-next"[^>]*disabled=""|<button[^>]*disabled=""[^>]*data-testid="version-next"/);
    expect(middle).not.toMatch(/disabled/);
  });

  it("enables only the arrow leading to a branch at each end", () => {
    for (const [at, enabled] of [[0, "version-next"], [2, "version-previous"]] as const) {
      const buttons = Array.from(render(at).matchAll(/<button\b[^>]*>/g), ([tag]) => tag);
      expect(buttons.map((tag) => tag.match(/\bdata-testid="([^"]+)"/)?.[1])).toEqual(["version-previous", "version-next"]);
      expect(buttons.filter((tag) => !/\sdisabled(?:[\s=>])/.test(tag))).toEqual([
        expect.stringContaining(`data-testid="${enabled}"`)
      ]);
    }
  });

  it("draws real arrow icons, not an empty block", () => {
    for (const at of [0, 1, 2]) {
      const buttons = render(at).match(/<button[\s\S]*?<\/button>/g)!;
      expect(buttons).toHaveLength(2);
      for (const button of buttons) expect(button).toMatch(/<svg[^>]*aria-hidden="true"/);
    }
  });

  it("names the branch beside its position", () => {
    expect(render(0)).toContain("Original");
    expect(render(0)).not.toContain("as written");
  });

  it("moves with ← → ↑ ↓ Home End, clamped to the versions, and takes no other key", () => {
    expect([switcherMove("ArrowLeft", 1, 3), switcherMove("ArrowRight", 1, 3), switcherMove("ArrowDown", 1, 3), switcherMove("ArrowUp", 1, 3)]).toEqual([0, 2, 0, 2]);
    expect([switcherMove("Home", 2, 3), switcherMove("End", 0, 3)]).toEqual([0, 2]);
    expect([switcherMove("ArrowLeft", 0, 3), switcherMove("ArrowRight", 2, 3)]).toEqual([0, 2]);
    expect([switcherMove("Enter", 1, 3), switcherMove("a", 1, 3)]).toEqual([undefined, undefined]);
  });

  it("draws the arrows as bordered 44 px buttons with 20 px icons, so they read as controls", () => {
    const css = readFileSync(new URL("./story.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.version-step\s*\{[^}]*border:\s*1px solid var\(--border\)/);
    expect(css).toMatch(/\.version-step\s*\{[^}]*background:\s*var\(--surface\)/);
    for (const button of render(1).match(/<button[\s\S]*?<\/button>/g)!) expect(button).toMatch(/<svg[^>]*width="20"/);
  });

  it("says which branch you are on in a visible, emphasised label beside the arrows", () => {
    const css = readFileSync(new URL("./story.css", import.meta.url), "utf8");
    expect(render(1)).toMatch(/<span class="version-label"[^>]*data-testid="version-label"[^>]*>Branch 2 of 3<\/span>/);
    expect(css).toMatch(/\.version-label\s*\{[^}]*font-weight:\s*600/);
    expect(css).toMatch(/\.version-label\s*\{[^}]*color:\s*var\(--text\)/);
  });
});
