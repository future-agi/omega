// Which step a cancel stopped, over the real HTTP routes in one process: the real runner, Studio's dev store
// and run index. Two agent steps run in the same superstep, each on a function model (deterministic): `check`
// fails on its own at once, `draft` waits until the test releases it. Cancelling then stops `draft` only.
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { isStudioCancelledStep, STUDIO_CANCELLED_STEP_ERROR, StudioClient, type StudioSseFrame } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";

const handles: StudioServerHandle[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(handles.splice(0).map((handle) => handle.close()));
});

const workflow: AgentWorkflow = {
  id: "parallel", name: "Check and draft", entryNodeIds: ["input"],
  nodes: [
    { id: "input", kind: "input" },
    { id: "check", kind: "agent", config: { agentId: "checker" } },
    { id: "draft", kind: "agent", config: { agentId: "drafter" } }
  ],
  edges: [{ id: "input-check", source: "input", target: "check" }, { id: "input-draft", source: "input", target: "draft" }]
};

async function server(): Promise<{ client: StudioClient; drafting: Promise<void> }> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  let drafting!: () => void;
  const started = new Promise<void>((resolve) => { drafting = resolve; });
  const checker = functionModel({ id: "checker-function-deterministic", respond: async () => { throw new Error("the checker found a problem"); } });
  const drafter = functionModel({ id: "drafter-function-deterministic", respond: async () => { drafting(); await gate; return "Draft"; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(checker).register(drafter) });
  const handle = await startStudioServer({ store: new InMemoryWorkflowRunStore(), fixture: { workflow, runnerOptions: { runtime, agents: [
    { id: "checker", name: "Checker", model: checker.id, instructions: "Check", tools: [] },
    { id: "drafter", name: "Drafter", model: drafter.id, instructions: "Draft", tools: [] }
  ] } } });
  handles.push(handle);
  return { client: new StudioClient({ baseUrl: handle.url, token: handle.token }), drafting: started };
}

describe("the step a cancel stopped (function models (deterministic))", () => {
  it("is the one marked cancelled: its error is the cancel's, while a step that failed on its own keeps its own error", async () => {
    const { client, drafting } = await server();
    const frames: StudioSseFrame[] = [];
    const run = await client.run({ input: "go" }, { background: true });
    const stream = client.streamRun(run.id, { onFrame: (frame) => { frames.push(frame); } });
    await drafting;
    // `check` has failed on its own while `draft` still runs: the superstep waits for both.
    await expect.poll(() => frames.some((frame) => frame.event === "workflow.step.failed" && JSON.parse(frame.data).nodeId === "check")).toBe(true);
    const cancelled = await client.cancel(run.id);
    await stream.done;
    expect(cancelled.status).toBe("cancelled");
    const steps = Object.fromEntries(cancelled.steps.map((step) => [step.nodeId, step]));
    expect(steps.draft).toMatchObject({ status: "failed", error: STUDIO_CANCELLED_STEP_ERROR });
    expect(steps.check).toMatchObject({ status: "failed" });
    expect(steps.check!.error).toContain("the checker found a problem");
    expect(isStudioCancelledStep(steps.draft)).toBe(true);
    expect(isStudioCancelledStep(steps.check)).toBe(false);
    expect(isStudioCancelledStep(steps.input)).toBe(false);
    // The live frames carry the same step records, so a page following the stream can tell them apart too.
    const failedFrames = frames.filter((frame) => frame.event === "workflow.step.failed").map((frame) => JSON.parse(frame.data));
    expect(Object.fromEntries(failedFrames.map((frame) => [frame.nodeId, isStudioCancelledStep(frame.step)]))).toEqual({ check: false, draft: true });
    expect(frames.at(-1)).toMatchObject({ event: "studio.end" });
    expect(JSON.parse(frames.at(-1)!.data)).toMatchObject({ status: "cancelled" });
  });
});
