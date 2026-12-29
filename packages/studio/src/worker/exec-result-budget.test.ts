// A worker run whose events and result are too large to send the parent ends failed with a reason that names only sizes,
// instead of an attempt the parent loses (a reply carrying a ~21 MiB file left its channel run without an answer).
import { describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { executeWorkerAttempt, returnableRun, runResultTooLargeMessage } from "./exec.js";

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "nodes.in" } }],
  edges: [{ id: "a", source: "in", target: "out" }]
};
const MiB = 1024 * 1024;

function run(input: unknown, runResultMaxBytes?: number) {
  const sent: number[] = [];
  const finished = executeWorkerAttempt({
    fixtures: new Map([["entry", { workflow: echo }]]),
    sendEvent: async (message) => { sent.push(JSON.stringify(message.event).length); return {}; },
    askTool: async () => ({ approved: false, reason: "No tools in this fixture." }),
    ...(runResultMaxBytes === undefined ? {} : { runResultMaxBytes })
  } as Parameters<typeof executeWorkerAttempt>[0], { entryId: "entry", attempt: `attempt-${sent.length}-${String(input).length}`, input, context: {}, liveBreakpoints: false } as Parameters<typeof executeWorkerAttempt>[1]);
  return { finished, sent };
}

describe("a worker run too large to send the parent", () => {
  it("ends failed with the size and the limit, and sends no event past the budget", async () => {
    const { finished, sent } = run("x".repeat(2 * MiB), MiB);
    const result = await finished;
    expect(result.status).toBe("failed");
    expect(result.steps).toEqual([]);
    expect(result.checkpoints).toEqual([]);
    const error = (result.output as { error: string }).error;
    expect(error).toMatch(/^run result too large to return \(\d+\.\d MB; the limit is 1 MB\)\. .*write it to a file and return the file's path\.$/);
    expect(error).not.toContain("xxxx");
    expect(sent.reduce((total, bytes) => total + bytes, 0)).toBeLessThanOrEqual(MiB);
    expect(result.id).toMatch(/^workflow_run_/);
    expect(result.workflowId).toBe("echo");
  });

  it("keeps the end and the output of a finished run whose copies of a value are over the budget, and says which were not kept", async () => {
    const answer = { rows: "x".repeat(100 * 1024) }, size = (value: unknown) => JSON.stringify(value).length;
    const events = run(answer), whole = await events.finished;
    const told = events.sent.reduce((total, bytes) => total + bytes, 0);
    const kept = size(whole.output) + size(whole.steps[0]!.input) + size(whole.checkpoints.at(-1)) + 20 * 1024;
    expect(kept).toBeLessThan(size(whole));
    const { finished } = run(answer, told + kept);
    const result = await finished;
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(answer);
    expect(result.checkpoints.map((checkpoint) => checkpoint.phase)).toEqual(["finished"]);
    expect(result.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    for (const step of result.steps) expect(step.output).toMatch(/^Not kept here: 0\.1 MB\. .*write it to a file and return the file's path\.$/);
    // What the run was asked is read as the person's own words, and offered again for the next run: whole, or not there.
    expect(result.steps[0]!.input).toEqual(answer);
    const tight = await run(answer, told + size(whole.output) + 20 * 1024).finished;
    expect(tight).toMatchObject({ status: "succeeded", output: answer, checkpoints: [] });
    expect(tight.steps[0]).not.toHaveProperty("input");
  });

  it("keeps what a run that failed by itself says, and fails one that waits, which its checkpoints alone let go on", () => {
    const step = { nodeId: "a", kind: "tool", status: "succeeded", output: "y".repeat(MiB), metadata: { note: "z".repeat(MiB) }, startedAt: "", endedAt: "" };
    const base = { id: "workflow_run_1", workflowId: "echo", traceId: "trace_1", startedAt: "2026-11-30T00:00:00.000Z", endedAt: "2026-11-30T00:00:01.000Z", supersteps: 1,
      steps: [step], checkpoints: [{ id: "cp", state: { nodes: { a: step } } }] } as unknown as Parameters<typeof returnableRun>[0];
    const failed = returnableRun({ ...base, status: "failed", output: { error: "The shop said no" } }, 2 * MiB, MiB);
    expect(failed).toMatchObject({ status: "failed", output: { error: "The shop said no" }, checkpoints: [] });
    expect(failed.steps[0]).not.toHaveProperty("metadata");
    expect(returnableRun({ ...base, status: "waiting", output: null }, 2 * MiB, MiB).output).toMatchObject({ error: expect.stringMatching(/^run result too large to return/) });
  });

  it("returns a run under the budget as it ran", async () => {
    const { finished } = run("a small answer", MiB);
    const result = await finished;
    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("a small answer");
  });

  it("fails a result whose JSON is over the limit after its events, and names the engine's longest string when it cannot be measured", () => {
    const base = { id: "workflow_run_1", workflowId: "echo", traceId: "trace_1", status: "succeeded" as const, startedAt: "2026-11-30T00:00:00.000Z",
      endedAt: "2026-11-30T00:00:01.000Z", supersteps: 1, output: "y".repeat(MiB), steps: [], checkpoints: [] };
    expect(returnableRun(base, 2 * MiB, 0).status).toBe("succeeded");
    const over = returnableRun(base, 2 * MiB, 1.5 * MiB);
    expect(over).toMatchObject({ id: "workflow_run_1", status: "failed", steps: [], checkpoints: [] });
    expect((over.output as { error: string }).error).toMatch(/^run result too large to return \(2\.5 MB; the limit is 2 MB\)\. .*write it to a file/);
    expect(runResultTooLargeMessage(undefined, 256 * MiB)).toBe("run result too large to return (over 256 MB; the limit is 256 MB)");
  });
});
