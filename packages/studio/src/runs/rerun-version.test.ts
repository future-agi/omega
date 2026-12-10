// "Run this turn again" is a VERSION of that turn (verdict S1-r10 major; STUDIO-10X §4, §6.4.1), over the real routes,
// the real runner and the SQLite dev store: `POST /runs/{id}/rerun` replays the turn from its own stored input (the
// same history the turn was asked with) and its lineage names the run it repeats (relation `replay`, from no
// checkpoint), so a thread's runs list it under that run and the story numbers it "Version 2 of 2", never a new turn.
// A run that must wait (queued) gets its lineage too, once its row exists. Function models (deterministic).
import { afterEach, describe, expect, it } from "vitest";
import { listReceipts } from "@omega/studio-protocol/client";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";

const servers: W5Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });
async function start(): Promise<W5Server> {
  const server = await startW5();
  servers.push(server);
  return server;
}

// A third turn as a chat agent is sent it: its question, with the two turns before it as history.
const TURN_3 = {
  message: "How much was refunded, and for which order?",
  messages: [
    { role: "user", content: "My order A-1001 never arrived" }, { role: "assistant", content: "I am sorry. I can refund it." },
    { role: "user", content: "Can you refund it instead?" }, { role: "assistant", content: "Refunded $89.00 for A-1001." }
  ]
};

describe("Run this turn again makes a version of the turn (function models, deterministic)", { timeout: 40_000 }, () => {
  it("replays the turn's own stored input; its lineage points at the turn; the thread lists it under that run", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "talk" });
    const first = await w5.client.runOnThread(thread.id, { input: "turn 1" });
    const third = await w5.client.runOnThread(thread.id, { input: TURN_3 });
    expect(third.status).toBe("succeeded");
    const again = await w5.client.rerun(third.id);
    expect(again).toMatchObject({ status: "succeeded", threadId: thread.id, entryId: "talk", policy: { rerunOf: third.id } });
    expect(again.lineage).toEqual({
      relation: "replay", parentRunId: third.id, parentCheckpointId: null, parentStep: null, rootRunId: third.id,
      editedNodeIds: [], inheritedNodeIds: [], reason: null, createdAt: expect.any(String)
    });
    // The same input the turn was asked with, history and all, as stored and as its input step received it.
    const stored = (id: string) => w5.devStore.index.get(id)?.input;
    expect(stored(again.id)?.input).toEqual(TURN_3);
    expect(stored(again.id)?.input).toEqual(stored(third.id)?.input);
    expect(stored(again.id)?.sessionId).toBe(stored(third.id)?.sessionId);
    expect(again.steps.find((step) => step.nodeId === "input")?.input).toEqual(TURN_3);
    // The thread's runs: the version names the run it repeats, so the rail and the story put it under that turn.
    const listed = (await w5.client.getThread(thread.id)).runs;
    expect(listed.map((run) => [run.id, run.parentRunId ?? null, run.relation ?? null])).toEqual([
      [first.id, null, null], [third.id, null, null], [again.id, third.id, "replay"]
    ]);
    // Its run record entry is a replay on the new run, naming the run it repeats in its detail and never in its words.
    const entries = (await listReceipts(w5.client, { runId: again.id })).receipts.filter((item) => item.operationId === "rerunRun");
    expect(entries.map((item) => [item.action, item.summary, item.detail.parentRunId])).toEqual([
      ["run.replay", "Ran the turn again from its own input", third.id]
    ]);
    // A version of a version keeps the chain's root; the turn it repeats is untouched.
    const twice = await w5.client.rerun(again.id);
    expect(twice.lineage).toMatchObject({ relation: "replay", parentRunId: again.id, rootRunId: third.id });
    expect((await w5.client.getRun(third.id)).lineage).toBeUndefined();
  });

  it("a queued Run again (afterSeconds) has its lineage from the moment it is accepted", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "talk" });
    const turn = await w5.client.runOnThread(thread.id, { input: "turn 1" });
    const queued = await w5.client.rerun(turn.id, { afterSeconds: 1 }, { background: true });
    expect(queued).toMatchObject({ status: "queued", lineage: { relation: "replay", parentRunId: turn.id, parentStep: null } });
    const ended = await w5.client.join(queued.id);
    expect(ended).toMatchObject({ status: "succeeded", lineage: { relation: "replay", parentRunId: turn.id } });
    expect(w5.devStore.index.get(queued.id)?.input.input).toEqual("turn 1");
  });
});
