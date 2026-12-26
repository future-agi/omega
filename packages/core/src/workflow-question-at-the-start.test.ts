// A step that waits for an answer and has no step before it: it goes on with the input it was asked with, whatever finished beside it.
import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import {
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowNode,
  type AgentWorkflowRunOutput,
  AgentWorkflowRunner,
} from "./workflow.js";
import { workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";

const note = defineTool({
  name: "note",
  description: "Writes a note.",
  inputSchema: { type: "object" },
  execute: async () => ({ ok: true, value: "noted" }),
});
const runtime = new OmegaRuntime({
  providers: new ProviderRegistry(),
  tools: new ToolRegistry().register(note),
});
const runner = () => new AgentWorkflowRunner({ runtime, toolJournal: "off" });

const approval = (id: string): AgentWorkflowNode => ({
  id,
  kind: "approval",
  config: { approvalId: id },
});
const wait = (id: string): AgentWorkflowNode => ({ id, kind: "wait", config: { resumeKey: id } });
const tool: AgentWorkflowNode = { id: "note", kind: "tool", config: { tool: "note", input: {} } };
const side = (nodes: AgentWorkflowNode[], more: Partial<AgentWorkflow> = {}): AgentWorkflow => ({
  id: "side-by-side",
  name: "Side by side",
  nodes,
  edges: [],
  ...more,
});

const INPUT = { order: 7 };
type Answers = { readonly approve?: string; readonly resume?: Readonly<Record<string, JsonValue>> };

/** The approval that waits, as a person's list of open approvals names it. */
function open(workflow: AgentWorkflow, run: AgentWorkflowRunOutput, approvalId: string): string {
  const record = workflowRunRecord({ workflow, input: { input: INPUT }, run });
  const request = workflowRunApprovalRequests(record).find((one) => one.approvalId === approvalId);
  return String(request?.id);
}

function answer(
  workflow: AgentWorkflow,
  run: AgentWorkflowRunOutput,
  { approve, resume }: Answers,
  checkpoint: AgentWorkflowCheckpoint = run.checkpoints.at(-1)!,
): Promise<AgentWorkflowRunOutput> {
  const metadata: JsonObject = {
    ...(approve === undefined
      ? {}
      : { workflowApprovals: { [open(workflow, run, approve)]: true } }),
    ...(resume === undefined ? {} : { workflowResumes: { ...resume } }),
  };
  return runner().resume(
    workflow,
    { input: INPUT, metadata },
    {
      checkpoint: structuredClone(checkpoint),
      runId: run.id,
      previousCheckpoints: run.checkpoints,
    },
  );
}

/** What each step that finished was given. */
const given = (run: AgentWorkflowRunOutput) =>
  Object.fromEntries(
    run.steps
      .filter((step) => step.status === "succeeded")
      .map((step) => [step.nodeId, step.input]),
  );

describe("an approval that starts a graph", () => {
  it("can be given when a step beside it has finished", async () => {
    const workflow = side([approval("release"), tool]);
    const waiting = await runner().run(workflow, { input: INPUT });
    expect(waiting.status).toBe("waiting");
    const done = await answer(workflow, waiting, { approve: "release" });
    expect(done.status).toBe("succeeded");
    expect(given(done).release).toEqual(INPUT);
  });

  it("can be given after another question of the run was answered", async () => {
    const workflow = side([approval("release"), wait("colour")]);
    const waiting = await runner().run(workflow, { input: INPUT });
    const asked = await answer(workflow, waiting, { resume: { colour: "red" } });
    expect(asked.status).toBe("waiting");
    const done = await answer(workflow, asked, { approve: "release" });
    expect(done.status).toBe("succeeded");
    expect(given(done)).toEqual({ colour: INPUT, release: INPUT });
  });

  it("can be given after two others, in any order", async () => {
    const workflow = side([approval("a"), approval("b"), approval("c")]);
    let run = await runner().run(workflow, { input: INPUT });
    for (const approve of ["b", "c", "a"]) run = await answer(workflow, run, { approve });
    expect(run.status).toBe("succeeded");
    expect(given(run)).toEqual({ a: INPUT, b: INPUT, c: INPUT });
  });

  it("can be given in a workflow that is a step of another one", async () => {
    const child = side([approval("release"), wait("colour")], { id: "child" });
    const workflow = side([{ id: "sub", kind: "workflow", config: { workflow: child } }]);
    const waiting = await runner().run(workflow, { input: INPUT });
    const asked = await answer(workflow, waiting, { resume: { "sub/colour": "red" } });
    const done = await answer(workflow, asked, { approve: "sub/release" });
    expect(done.status).toBe("succeeded");
  });

  it("is refused when what was shown is not what the step was asked with", async () => {
    const workflow = side([approval("release"), wait("colour")]);
    const waiting = await runner().run(workflow, { input: INPUT });
    const asked = await answer(workflow, waiting, { resume: { colour: "red" } });
    const checkpoint = structuredClone(asked.checkpoints.at(-1)!);
    const steps = checkpoint.state.steps as unknown as {
      nodeId: string;
      superstep: number;
      input: JsonValue;
    }[];
    for (const step of steps)
      if (step.nodeId === "release" && step.superstep === checkpoint.superstep)
        step.input = { order: 8 };
    await expect(answer(workflow, asked, { approve: "release" }, checkpoint)).rejects.toThrow(
      "Approval decision does not match the current gate arguments.",
    );
  });
});

it("a wait that starts a graph is given its own input, not the output of the step beside it", async () => {
  const workflow = side([wait("size"), wait("colour"), tool]);
  const waiting = await runner().run(workflow, { input: INPUT });
  const asked = await answer(workflow, waiting, { resume: { colour: "red" } });
  const done = await answer(workflow, asked, { resume: { size: "large" } });
  expect(done.status).toBe("succeeded");
  expect(given(done)).toMatchObject({ colour: INPUT, size: INPUT });
});

it("approvals that a goto started, with no edge to them, can be given one after the other", async () => {
  const workflow = side([wait("ask"), approval("a"), approval("b")], { entryNodeIds: ["ask"] });
  const waiting = await runner().run(workflow, { input: INPUT });
  const last = waiting.checkpoints.at(-1)!;
  const goto = {
    ...last,
    nextNodeIds: ["ask", "a", "b"],
    state: { ...last.state, gotoRuns: ["a", "b"] },
  };
  let run = await answer(workflow, waiting, { resume: { ask: "go" } }, goto);
  expect(run.status).toBe("waiting");
  for (const approve of ["a", "b"]) run = await answer(workflow, run, { approve });
  expect(run.status).toBe("succeeded");
  expect(given(run)).toEqual({ ask: INPUT, a: INPUT, b: INPUT });
});
