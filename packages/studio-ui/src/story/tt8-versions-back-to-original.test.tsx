// A fork's branch switcher holds a labelled "Back to original" button beside "Branch 2 of 2", so the way back to the turn as
// asked does not hang on an arrow; the original's own switcher has none.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Turn, TurnVersion } from "./turn-model.js";
import { VersionsSwitcher } from "./VersionsSwitcher.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const version = (runId: string, number: number, relation: TurnVersion["relation"]): TurnVersion =>
  ({ runId, number, createdMs: number, relation, parentNumber: number === 1 ? undefined : 1, editedNodeIds: [], fromStep: 2 });
const turn = { number: 1, versions: [version("run-original", 1, "as-written"), version("run-fork", 2, "fork"), version("run-fork-2", 3, "fork")] } as unknown as Turn;
const render = (at: number) => renderToStaticMarkup(<VersionsSwitcher turn={turn} version={turn.versions[at]!} onPick={() => undefined} />);

describe("a fork's way back to the original", () => {
  it("shows a labelled Back to original button on a fork", () => {
    for (const at of [1, 2]) expect(render(at)).toMatch(/<button[^>]*data-testid="version-back"[^>]*>Back to original<\/button>/);
  });

  it("shows no Back to original button on the original", () => {
    expect(render(0)).not.toContain("version-back");
    expect(render(0)).not.toContain("Back to original");
  });

  it("opens the original branch from a fork two branches away", () => {
    const picked: string[] = [];
    const host = new ActionHost(() => <VersionsSwitcher turn={turn} version={turn.versions[2]!} onPick={(runId) => picked.push(runId)} />);
    expect(controls(host.tree, "version-back")).toHaveLength(1);
    click(host, "version-back");
    expect(picked).toEqual(["run-original"]);
    host.unmount();
  });
});
