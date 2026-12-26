// A run that was cut off in a tool call: with a journal the next call ends failed, and its error names the ways to go on.
// The one of a program of its own is taken here as the text says; the server's way is in packages/studio/src/fork/fork-unknown-outcome.test.ts.
import { describe, expect, it, vi } from "vitest";
import { createOmega, defineWorkflow, inputStep, tool, toolStep } from "./framework.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./index.js";
import { InMemoryWorkflowRunStore } from "./workflow-runs.js";
import { createWorkflowCheckpointer } from "./workflow-thread-checkpointer.js";

/** input -> charge -> ship on one thread, with a first call that never comes back from ship. */
async function cutOff(annotations: { readonly idempotent?: true } = {}) {
  const calls: string[] = [];
  const store = new InMemoryWorkflowRunStore();
  const app = createOmega({
    journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "orders" },
  });
  const step = (name: string) =>
    toolStep(
      name,
      tool({
        name,
        description: `Step: ${name}.`,
        inputSchema: { id: "string" },
        ...(name === "ship" ? { annotations } : {}),
        execute: ({ id }: { id: string }) => {
          calls.push(name);
          return calls.join() === "charge,ship" ? new Promise(() => undefined) : { id };
        },
      }),
      { arguments: { id: "{{input.id}}" } },
    );
  const graph = defineWorkflow({
    id: "order",
    name: "Order",
    steps: [inputStep(), step("charge"), step("ship")],
  });
  // A checkpointer of its own per call knows nothing of the other calls, as a new process would.
  const call = () =>
    app.runWorkflow(
      graph,
      { id: "o1" },
      { threadId: "order-1", checkpointer: createWorkflowCheckpointer({ store }) },
    );
  void call();
  await vi.waitFor(() => expect(calls).toEqual(["charge", "ship"]));
  return { app, graph, calls, call };
}
const UNKNOWN = {
  error: expect.stringMatching(
    /^Durable tool step \S+ \(workflow step "ship", tool "ship"\) is started; .+ go on from this run's last checkpoint, .+ to app\.resumeWorkflow\.$/u,
  ),
};

describe("a run that was cut off in a tool call whose outcome is not known", () => {
  it("goes on with resumeWorkflow from its last checkpoint", async () => {
    const { app, graph, calls, call } = await cutOff();
    const refused = await call();
    expect(refused.output).toEqual(UNKNOWN);
    const done = await app.resumeWorkflow(
      graph,
      { id: "o1" },
      {
        checkpoint: refused.checkpoints.at(-1)!,
        previousSteps: refused.steps,
        previousCheckpoints: refused.checkpoints,
      },
    );
    expect(done.status).toBe("succeeded");
    expect(calls).toEqual(["charge", "ship", "ship"]);
  });

  it("goes on at once when the tool says that it may repeat", async () => {
    const { calls, call } = await cutOff({ idempotent: true });
    expect((await call()).status).toBe("succeeded");
    expect(calls).toEqual(["charge", "ship", "ship"]);
  });
});
