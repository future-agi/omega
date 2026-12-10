import { expect, it } from "vitest";
import {
  approvalStep, createOmega, defineTool, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep, toolStep,
  waitStep, workflowEdge, workflowRunRecord
} from "@omega/core";
import { interruptsOfRecord } from "../interrupts/projection.js";
import { studioResumeInput } from "../resume-input.js";

it("offers the scoped reply at a mixed map checkpoint without continuing past an approval", async () => {
  const child = defineWorkflow({
    name: "Per item", entryNodeIds: ["route"],
    steps: [inputStep("route"), outputStep("stop"), waitStep("ask", { resumeKey: "reply", reason: "Supply a reply" }),
      approvalStep("gate", { approvalId: "release" })],
    edges: ["stop", "ask", "gate"].map(target => workflowEdge("route", target, { condition: { path: "output.route", equals: target } }))
  });
  const flow = defineWorkflow({ name: "Batch", steps: [mapStep("m", child)] });
  const app = createOmega();
  const input = [{ route: "stop" }, { route: "ask" }, { route: "gate" }];
  const breakpoints = { before: ["m:stop"] };
  const run = await app.runWorkflow(flow, input, { breakpoints });
  const record = workflowRunRecord({ workflow: flow.workflow, input: { input }, run });
  const checkpoint = run.checkpoints.at(-1)!;
  expect(run.steps.at(-1)?.waiting).toMatchObject({ kind: "breakpoint", pending: [
    { kind: "breakpoint" }, { kind: "wait", resumeKey: "m[1]/reply" }, { kind: "approval", approvalId: "m[2]/release" }
  ] });
  expect(interruptsOfRecord(record)).toMatchObject([
    { kind: "approval", nodeId: "m", key: "m[2]/release", checkpointId: checkpoint.id },
    { kind: "wait", nodeId: "m", key: "m[1]/reply", reason: "Supply a reply", checkpointId: checkpoint.id }
  ]);
  const answer = studioResumeInput(record, { checkpointId: checkpoint.id, metadata: { workflowResumes: { "m[1]/reply": "Ready" } } });
  const next = await app.resumeWorkflow(flow, input, { checkpoint, breakpoints, metadata: answer.metadata ?? {} });
  expect(interruptsOfRecord(workflowRunRecord({ workflow: flow.workflow, input: answer, run: next }))).toMatchObject([
    { kind: "approval", key: "m[2]/release" }
  ]);
});

it("pairs each scoped map reply with its own nested wait schema", async () => {
  const item = defineWorkflow({
    name: "Per item", entryNodeIds: ["route"],
    steps: [inputStep("route"), waitStep("quantity", { resumeKey: "reply", config: { answerSchema: { type: "integer" } } }),
      waitStep("title", { resumeKey: "reply", config: { answerSchema: { type: "string" } } }), waitStep("other", { resumeKey: "reply" })],
    edges: ["quantity", "title", "other"].map(target => workflowEdge("route", target, { condition: { path: "output.route", equals: target } }))
  });
  const batch = defineWorkflow({ name: "Batch", steps: [mapStep("items", item)] });
  const flow = defineWorkflow({ name: "Review", steps: [subworkflowStep("review", batch, { config: { answerSchema: { type: "boolean" } } })] });
  const input = [{ route: "title" }, { route: "other" }, { route: "quantity" }];
  const run = await createOmega().runWorkflow(flow, input);
  // Older stored runs record the invocation path, but not the schema.
  const legacy = JSON.parse(JSON.stringify(run, (key, value) => key === "answerSchema" ? undefined : value)) as typeof run;
  for (const stored of [run, legacy]) {
    const record = workflowRunRecord({ workflow: flow.workflow, input: { input }, run: stored });
    expect(interruptsOfRecord(record)).toMatchObject([
      { nodeId: "review", key: "review/items[0]/reply", answerSchema: { type: "string" } },
      { nodeId: "review", key: "review/items[1]/reply", answerSchema: null },
      { nodeId: "review", key: "review/items[2]/reply", answerSchema: { type: "integer" } }
    ]);
  }
});

it("retains the answer schema for a reply requested by a sent child step", async () => {
  const route = defineTool({ name: "request-count", description: "Request a count", inputSchema: { type: "object" }, returnsCommand: true,
    execute: () => ({ omegaCommand: { send: [{ node: "count", input: {} }] } }) });
  const child = defineWorkflow({ name: "Collect", steps: [toolStep("route", route),
    waitStep("count", { resumeKey: "reply", config: { answerSchema: { type: "integer" } } })] });
  const flow = defineWorkflow({ name: "Review", steps: [subworkflowStep("review", child)] });
  const run = await createOmega().runWorkflow(flow, {});
  const record = workflowRunRecord({ workflow: flow.workflow, input: { input: {} }, run });
  expect(interruptsOfRecord(record)).toMatchObject([{ nodeId: "review", key: "review/reply", answerSchema: { type: "integer" } }]);
});
