// The runs a thread command could resume (studioThreadCommandRuns): the front authorizes each of them before the command is
// forwarded, so the set holds the runs the command can take: each run with a pending interrupt, and the thread's newest. A run
// that is still under way is not in it: if it pauses before the command is taken, the command refuses it instead (run-command.ts).
import { describe, expect, it } from "vitest";
import type { StudioServerState } from "../routes/route.js";
import { studioThreadCommandRuns } from "./run-command.js";

function fakeState(runs: readonly string[], pending: readonly string[], status: Record<string, string>): StudioServerState {
  const rows = pending.map((runId, i) => ({ id: `i${i}`, runId, threadId: "t1", status: "pending" }));
  return {
    controls: { recover: () => undefined, interrupts: { syncAll: async () => undefined, store: { list: () => rows }, view: (row: unknown) => row } },
    devStore: { threads: { runsOf: () => runs }, index: { get: (id: string) => (status[id] === undefined ? undefined : { status: status[id] }) } }
  } as unknown as StudioServerState;
}

describe("the runs a thread command could resume", () => {
  it("are the runs with a pending interrupt and the newest run, not a run still under way", async () => {
    const state = fakeState(["r1", "r2", "r3"], ["r1"], { r1: "waiting", r2: "running", r3: "succeeded" });
    expect((await studioThreadCommandRuns(state, "t1")).runIds).toEqual(["r1", "r3"]);
  });

  it("take the newest run with a pending interrupt as the run the command resumes", async () => {
    const state = fakeState(["r1", "r2"], ["r1", "r2"], { r1: "waiting", r2: "waiting" });
    const taken = await studioThreadCommandRuns(state, "t1");
    expect(taken.runIds).toEqual(["r1", "r2"]);
    expect(taken.pending.map((row) => row.runId)).toEqual(["r2"]);
  });
});
