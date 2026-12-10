// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useRunDrawer } from "../app/run-drawer.js";
import { evaluatorsMenuItem } from "../evaluators/evaluators-menu.js";
import { runFromView } from "../run/run-model.js";
import { runsMenuItem } from "../runs/runs-menu.js";
import { copyAsCodeMenuItem } from "./menu-items.js";
import { RunMenu } from "./RunMenu.js";

vi.mock("../app/registry.js", () => ({ STUDIO_DRAWERS: [] }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: {} } }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = () => undefined;
const run = runFromView({
  id: "run-1", workflowId: "tree", traceId: "trace-1", status: "succeeded", entryId: "tree", threadId: "thread-1",
  createdAt: "", updatedAt: "", startedAt: "", endedAt: "", output: null, supersteps: 0, steps: [], checkpoints: []
});
const items = [runsMenuItem, evaluatorsMenuItem, copyAsCodeMenuItem];

function RunBar() {
  const drawer = useRunDrawer(run.runId);
  return <>
    <RunMenu items={items} context={{ run, openDrawer: drawer.openDrawer, openRunOptions: noop, runAgain: noop }} />
    {drawer.open !== undefined && (
      <aside role="dialog" aria-modal="true" aria-label={drawer.open.id} onKeyDown={(event) => {
        if (event.key === "Escape") drawer.close();
      }}><button type="button" autoFocus>Close</button></aside>
    )}
  </>;
}

it.each(items)("returns focus to More after dismissing $label from the run menu", async ({ id }) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<RunBar />); });
    const more = host.querySelector<HTMLButtonElement>('[data-testid="run-menu"]')!;
    more.focus();
    await act(async () => { more.click(); });
    const item = host.querySelector<HTMLButtonElement>(`[data-testid="run-menu-${id}"]`)!;
    item.focus();
    // jsdom doesn't synthesize the click from Enter; activate the focused menu item.
    await act(async () => { item.click(); });
    const close = host.querySelector<HTMLButtonElement>(`[aria-label="${id}"] button`)!;
    expect(document.activeElement).toBe(close);
    await act(async () => { close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});
