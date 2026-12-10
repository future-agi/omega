// Cancel on disconnect with a run store URL: the run's status is read from the run store the URL opens (async, no SQLite core),
// so a run another server executes is still cancelled when the last follower here leaves, and one that ended is left alone.
import { describe, expect, it, vi } from "vitest";
import { StudioRunRegistry } from "../../active-runs.js";
import type { StudioServerState } from "../../routes/route.js";

vi.mock("../../runs/cancel.js", () => ({ cancelStudioRunWith: vi.fn(async () => undefined) }));
const { cancelStudioRunWith } = await import("../../runs/cancel.js");
const { cancelStudioRunIfLive, followStudioRunClient } = await import("./disconnect.js");

function urlState(status: string) {
  const registry = new StudioRunRegistry();
  const policies = new Map([["A", { runId: "A", onDisconnect: "cancel" }]]);
  const runStore = { index: { get: vi.fn(async (id: string) => (id === "A" ? { id, status } : undefined)) }, events: {} };
  return { reads: { registry }, devStore: { runStoreExternal: true, runStore, policies: { get: (id: string) => policies.get(id) } } } as unknown as StudioServerState;
}
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe("cancel on disconnect with a run store URL", () => {
  it.each(["running", "queued"])("a %s run another server executes is cancelled when its last follower here leaves", async (status) => {
    vi.mocked(cancelStudioRunWith).mockClear();
    const state = urlState(status);
    const release = followStudioRunClient(state, "A");
    expect(() => release()).not.toThrow();
    await settle();
    expect(cancelStudioRunWith).toHaveBeenCalledWith(state, "A", "interrupt");
  });

  it("a run that ended is left alone, and a thread stream's direct cancel reads the same store", async () => {
    vi.mocked(cancelStudioRunWith).mockClear();
    const state = urlState("succeeded");
    expect(() => cancelStudioRunIfLive(state, "A")).not.toThrow();
    await settle();
    expect(cancelStudioRunWith).not.toHaveBeenCalled();
  });
});
