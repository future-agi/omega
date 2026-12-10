// A worker attempt that settled still hands a late `studio.subagent` event to its own event hook, and no other event.

import { describe, expect, it } from "vitest";
import { StudioRemoteAttempts, type StudioParentIpc } from "./attempts.js";

type Handler = (params: { attempt: string; event: object }) => Promise<unknown>;

function fakeIpc() {
  const handlers = new Map<string, Handler>();
  let attempt = "";
  const ipc = {
    handle: (name: string, handler: Handler) => { handlers.set(name, handler); },
    notify: () => undefined,
    call: async (_name: string, params: { attempt: string }) => {
      attempt = params.attempt;
      await handlers.get("event")!({ attempt, event: { kind: "workflow.started", workflowId: "w", workflowRunId: "run_a", traceId: "t" } });
      return { status: "succeeded" };
    }
  } as unknown as StudioParentIpc;
  return { ipc, event: (event: object) => handlers.get("event")!({ attempt, event }) };
}

describe("a settled worker attempt", () => {
  it("passes a late subagent event to the attempt's hook and refuses any other late event", async () => {
    const { ipc, event } = fakeIpc();
    const seen: string[] = [];
    const attempts = new StudioRemoteAttempts(() => undefined);
    attempts.bind(ipc);
    await attempts.run(ipc, 1, {
      entryId: "entry", input: "hi", options: { onEvent: (e: { kind: string }) => { seen.push(e.kind); } } as never
    });
    await expect(event({ kind: "studio.subagent", workflowRunId: "run_a", metadata: { phase: "finished" } })).resolves.toEqual({});
    expect(seen).toEqual(["workflow.started", "studio.subagent"]);
    await expect(event({ kind: "workflow.step.finished" })).rejects.toThrow(/no attempt/);
    expect(seen).toEqual(["workflow.started", "studio.subagent"]);
  });
});
