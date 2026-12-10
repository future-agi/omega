import { expect, it, vi } from "vitest";
import type { StudioServerState } from "../routes/route.js";
import { readRunView } from "./run-views.js";
import { priorChat } from "./thread-messages.js";

vi.mock("./run-views.js", () => ({ readRunView: vi.fn() }));

it("reports an unreadable fork source instead of substituting the latest branch's messages", async () => {
  const state = { devStore: {
    records: { threads: { runsOf: async () => ["source", "latest", "fork"] } },
    lineageRecords: { get: async () => undefined },
    policies: { get: (id: string) => id === "fork" ? { threadStateSeeded: true } : undefined },
    runStore: { index: { get: async (id: string) => ({ input: { metadata: id === "fork"
      ? { threadState: { runId: "source", checkpointId: "earliest" } } : {} } }) } }
  } } as unknown as StudioServerState;
  const fault = new Error("source checkpoints unavailable");
  let unreadable = true;
  vi.mocked(readRunView).mockImplementation(async (_state, id) => {
    if (id === "source" && unreadable) throw fault;
    const text = id === "source" ? "one" : "two";
    const checkpointId = id === "source" ? "earliest" : "later";
    const checkpoint = { id: checkpointId, state: { input: text, nodes: { echoer: { id, agentId: "echoer", content: text } } } };
    return { id, threadId: "thread", checkpoints: [checkpoint], lastCheckpointId: checkpointId } as unknown as Awaited<ReturnType<typeof readRunView>>;
  });
  await expect(priorChat(state, "thread", "fork")).rejects.toThrow(fault.message);
  unreadable = false;
  await expect(priorChat(state, "thread", "fork")).resolves.toMatchObject({ scope: "fork", messages: [
    { type: "human", content: "one" }, { type: "ai", content: "one" }
  ] });
});
