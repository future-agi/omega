import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Turn, TurnVersion } from "./turn-model.js";
import { VersionsSwitcher } from "./VersionsSwitcher.js";
import { readFileSync } from "node:fs";

const version = (runId: string, number: number): TurnVersion =>
  ({ runId, number, createdMs: number, relation: number === 1 ? "as-written" : "replay", parentNumber: number === 1 ? undefined : 1 });
const turn = { number: 2, versions: [version("a", 1), version("b", 2)] } as unknown as Turn;
const render = (at: number) => renderToStaticMarkup(<VersionsSwitcher turn={turn} version={turn.versions[at]!} onPick={() => undefined} />);

describe("the branch switcher", () => {
  it("says Branch 2 of 2 in plain words", () => {
    const html = render(1);
    expect(html).toContain("Branch 2 of 2");
    expect(html).not.toContain("Version 2 of 2");
  });
  it("has previous and next buttons with accessible names", () => {
    expect(render(1)).toMatch(/<button[^>]*aria-label="Previous branch"/);
    expect(render(0)).toMatch(/<button[^>]*aria-label="Next branch"/);
    const html = render(1);
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Branches of turn 2"');
  });
  it("shows a disabled arrow at an end, not a spacer", () => {
    expect(render(0)).toContain('data-testid="version-previous"');
    expect(render(0)).toMatch(/<button[^>]*disabled=""[^>]*>/);
    expect(render(1)).toContain('data-testid="version-next"');
    expect(render(1)).toMatch(/<button[^>]*disabled=""[^>]*>/);
    expect(render(0)).not.toContain("version-previous-end");
  });
  it("sizes the controls to a 44px tap target", () => {
    const css = readFileSync(new URL("./story.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.version-step\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.version-step\s*\{[^}]*min-width:\s*44px/);
  });
  it("draws a disabled arrow so it can be told from an enabled one", () => {
    const css = readFileSync(new URL("./story.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.version-step:disabled\s*\{[^}]*opacity:\s*0?\.\d+/);
    expect(css).toMatch(/\.version-step:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  });
});
