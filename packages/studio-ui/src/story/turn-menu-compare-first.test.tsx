// @vitest-environment jsdom
// On a fork or replay turn, Compare with the run it came from is the turn menu's first item, ahead of Subagents and
// Copy answer; on a turn without Compare with the run it came from, Subagents stays first.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { firstActions, TurnMenu } from "./TurnMenu.js";
import type { TurnAction } from "./turn-actions.js";

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

const action = (id: string, label: string, group: TurnAction["group"] = "turn"): TurnAction => ({ id, label, group, select: () => undefined });
const WITH_BOTH: readonly TurnAction[] = [
  action("audit", "Run record"),
  action("subagents", "Subagents"),
  action("compare-parent", "Compare with the run it came from"),
  action("open-parent", "Open the run it came from"),
  action("run-settings", "Run settings", "agent")
];
const SUBAGENTS_ONLY: readonly TurnAction[] = [
  action("audit", "Run record"),
  action("subagents", "Subagents"),
  action("run-settings", "Run settings", "agent")
];

async function mount(actions: readonly TurnAction[], onlyActions = false): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<TurnMenu answer="Done" link="#/t/thread_1?run=run_2" level="answers" setLevel={() => undefined} runId="run_2" actions={actions} onlyActions={onlyActions} />);
  });
  return host;
}

const trigger = () => host!.querySelector<HTMLButtonElement>('[data-testid="turn-menu"]')!;
const testIds = () => [...host!.querySelectorAll<HTMLElement>('[role="menu"] [role^="menuitem"]')].map((item) => item.getAttribute("data-testid"));

describe("a fork or replay turn lists Compare with the run it came from first in its ⋯ menu", () => {
  it("firstActions places compare-parent ahead of subagents when both are present", () => {
    const ordered = firstActions(WITH_BOTH);
    expect(ordered.first.map((item) => item.id)).toEqual(["compare-parent", "subagents"]);
    expect(ordered.rest.map((item) => item.id)).toEqual(["audit", "open-parent", "run-settings"]);
  });

  it("firstActions keeps subagents first when compare-parent is absent", () => {
    const ordered = firstActions(SUBAGENTS_ONLY);
    expect(ordered.first.map((item) => item.id)).toEqual(["subagents"]);
    expect(ordered.rest.map((item) => item.id)).toEqual(["audit", "run-settings"]);
  });

  it("renders Compare with the run it came from first in the open menu, followed by Subagents and Copy answer", async () => {
    await mount(WITH_BOTH);
    await act(async () => { trigger().click(); });
    expect(testIds().slice(0, 4)).toEqual(["turn-action-compare-parent", "turn-action-subagents", "turn-copy-answer", "turn-copy-link"]);
  });

  it("renders Compare with the run it came from first in a running turn's menu too", async () => {
    await mount(WITH_BOTH, true);
    await act(async () => { trigger().click(); });
    expect(testIds().slice(0, 2)).toEqual(["turn-action-compare-parent", "turn-action-subagents"]);
  });
});
