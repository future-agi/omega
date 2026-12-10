// A branch move says it is opening the branch until the story draws it, and the switcher keeps its place: it starts its own
// line at the left, so a longer branch name or the Back to original button do not move the arrows.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Turn, TurnVersion } from "./turn-model.js";
import { VersionsSwitcher } from "./VersionsSwitcher.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const version = (runId: string, number: number, relation: TurnVersion["relation"]): TurnVersion =>
  ({ runId, number, createdMs: number, relation, parentNumber: number === 1 ? undefined : 1, editedNodeIds: [], fromStep: 2 });
const turn = { number: 1, versions: [version("run-original", 1, "as-written"), version("run-fork", 2, "fork")] } as unknown as Turn;

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; vi.useRealTimers(); });
const words = () => renderToStaticMarkup(<>{host!.tree}</>).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

describe("a branch move", () => {
  it("says which branch is opening until the story shows it", () => {
    let at = 0;
    const picked: string[] = [];
    host = new ActionHost(() => <VersionsSwitcher turn={turn} version={turn.versions[at]!} onPick={(runId) => picked.push(runId)} />);
    expect(controls(host.tree, "version-opening")).toHaveLength(0);
    click(host, "version-next");
    expect(picked).toEqual(["run-fork"]);
    expect(controls(host.tree, "version-opening")).toHaveLength(1);
    expect(words()).toContain("Opening Branch 2…");
    at = 1; host.render();
    expect(controls(host.tree, "version-opening")).toHaveLength(0);
  });

  it("says Back to original is opening the original", () => {
    host = new ActionHost(() => <VersionsSwitcher turn={turn} version={turn.versions[1]!} onPick={() => undefined} />);
    click(host, "version-back");
    expect(words()).toContain("Opening Branch 1…");
  });

  it("drops the note when the branch does not open", () => {
    vi.useFakeTimers();
    host = new ActionHost(() => <VersionsSwitcher turn={turn} version={turn.versions[0]!} onPick={() => undefined} />);
    click(host, "version-next");
    vi.advanceTimersByTime(10_000);
    host.render();
    expect(controls(host.tree, "version-opening")).toHaveLength(0);
  });

  it("starts the switcher on its own line at the left, with even-width digits", () => {
    const css = readFileSync(new URL("./versions-switcher.css", import.meta.url), "utf8").replace(/\s+/g, " ");
    expect(css).toMatch(/\.turn-label \.turn-versions \{[^}]*flex-basis: 100%[^}]*\}/);
    expect(css).toMatch(/\.turn-label \.turn-versions \{[^}]*margin-left: 0[^}]*\}/);
    expect(css).toMatch(/\.version-label \{[^}]*font-variant-numeric: tabular-nums/);
  });
});
