// A settled worker attempt hands a late subagent end to its hook only when the event names the attempt's own run.

import { describe, expect, it } from "vitest";
import { StudioRemoteAttempts, type StudioParentIpc } from "./attempts.js";

type Handler = (params: { attempt: string; event: object }) => Promise<unknown>;

function fakeIpc(runId: string) {
  const handlers = new Map<string, Handler>();
  let attempt = "";
  const ipc = {
    handle: (name: string, handler: Handler) => { handlers.set(name, handler); },
    notify: () => undefined,
    call: async (_name: string, params: { attempt: string }) => {
      attempt = params.attempt;
      await handlers.get("event")!({ attempt, event: { kind: "workflow.started", workflowId: "w", workflowRunId: runId, traceId: "t" } });
      return { status: "succeeded", runId };
    }
  } as unknown as StudioParentIpc;
  return { ipc, event: (event: object) => handlers.get("event")!({ attempt, event }) };
}

const late = (runId: string) => ({ kind: "studio.subagent", workflowRunId: runId, metadata: { phase: "finished", sessionId: "s" } });

async function settled(runId: string) {
  const { ipc, event } = fakeIpc(runId);
  const seen: string[] = [];
  const attempts = new StudioRemoteAttempts(() => undefined);
  attempts.bind(ipc);
  await attempts.run(ipc, 1, {
    entryId: "entry", input: "hi",
    options: { onEvent: (e: { kind: string; workflowRunId?: string }) => { if (e.kind === "studio.subagent") seen.push(String(e.workflowRunId)); } } as unknown as Parameters<StudioRemoteAttempts["run"]>[2]["options"]
  });
  return { event, seen };
}

describe("a settled worker attempt of run A", () => {
  it("does not hand the hook a late subagent end that names run B", async () => {
    const { event, seen } = await settled("run_a");
    await Promise.resolve(event(late("run_b"))).catch(() => undefined);
    expect(seen).toEqual([]);
  });

  it("hands the hook a late subagent end that names run A", async () => {
    const { event, seen } = await settled("run_a");
    await event(late("run_a"));
    expect(seen).toEqual(["run_a"]);
  });
});
