// @vitest-environment jsdom
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCompareDeepLink } from "../app/EntryView.js";
import { useRunDrawer } from "../app/run-drawer.js";
import type { EntryRoute } from "../router/routes.js";
import { useRoute } from "../router/useRoute.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const baseHash = "#/e/entry?run=run-a";
const pairHash = `${baseHash}&cmp=run-a,a1,run-b,b1`;
const state = (runId: string, id: string): StudioCheckpointState => ({
  runId, threadId: null, checkpoint: { id, superstep: 0, createdAt: "2026-11-16T00:00:00Z", state: {}, phase: "after_superstep",
    completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] }
});
const api = {
  checkpoint: async (runId: string, id: string) => state(runId, id),
  checkpoints: async (runId: string) => ({ items: runId === "empty-run" ? [] : [state(runId, runId === "run-a" ? "a1" : "b1")] }),
  getRun: async () => undefined,
  listRuns: async () => ({ runs: [{ id: "run-a" }, { id: "run-b" }, { id: "empty-run" }] })
};

function RunPage({ route }: { route: EntryRoute }) {
  const drawers = useRunDrawer(route.runId);
  useCompareDeepLink(route, drawers);
  const { Drawer } = checkpointCompareDrawer;
  return <>
    <a href={pairHash}>Comparison link</a>
    {drawers.open && <Drawer close={drawers.close} entryId={route.entryId} runId={route.runId} run={undefined}
      threadId={undefined} focus={undefined} />}
  </>;
}

function Page() {
  const [route] = useRoute();
  return route.kind === "entry" ? <RunPage route={route} /> : null;
}

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  window.history.replaceState({ source: "run-page" }, "", baseHash);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { variant: "with a complete pair", clearPicker: false },
  { variant: "after a picker clears the pair", clearPicker: true }
])("Back dismisses a linked Compare $variant and releases Tab", async ({ clearPicker }) => {
  await act(async () => root.render(<Page />));
  const link = host.querySelector("a")!;
  link.focus();
  await act(async () => {
    const changed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
    link.click();
    await changed;
  });
  const close = host.querySelector('[data-testid="checkpoint-compare-close"]');
  expect(close).not.toBeNull();
  expect(document.activeElement).toBe(close);

  if (clearPicker) {
    const picker = host.querySelector<HTMLSelectElement>('[data-testid="compare-right-run"]')!;
    await act(async () => {
      picker.value = "empty-run";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(window.location.hash).toBe(baseHash);
    expect(close?.isConnected, "an empty picker clears the URL without dismissing Compare").toBe(true);
  }

  await act(async () => {
    const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    window.history.back();
    await popped;
  });
  expect(window.location.hash).toBe(baseHash);
  expect(window.history.state).toEqual({ source: "run-page" });
  expect(close?.isConnected, "Back dismisses Compare").toBe(false);
  expect(document.activeElement).toBe(link);
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  link.dispatchEvent(tab);
  expect(tab.defaultPrevented).toBe(false);
});
