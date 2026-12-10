// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "#/e/entry?run=run-a");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("leaves focus in a sheet that covers the comparison when the comparison opens beneath it", async () => {
  const api = { checkpoint: async () => { throw new Error("held"); }, checkpoints: async () => ({ items: [] }), getRun: async () => undefined, listRuns: async () => ({ runs: [] }) };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  const Drawer = checkpointCompareDrawer.Drawer;
  await act(async () => root.render(<>
    <div key="schedules" role="dialog" aria-modal="true" aria-label="Schedules"><button type="button" autoFocus>Close Schedules</button></div>
  </>));
  const covering = host.querySelector<HTMLButtonElement>('[aria-label="Schedules"] button')!;
  expect(document.activeElement).toBe(covering);
  await act(async () => root.render(<>
    <Drawer close={() => undefined} entryId="entry" runId="run-a" threadId={undefined} run={undefined} focus={undefined} />
    <div key="schedules" role="dialog" aria-modal="true" aria-label="Schedules"><button type="button" autoFocus>Close Schedules</button></div>
  </>));
  expect(host.querySelector('[data-testid="checkpoint-compare-close"]')).not.toBeNull();
  expect(document.activeElement).toBe(covering);
});
