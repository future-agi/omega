import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, agentStep, approvalStep, createOmega, defineWorkflow, tool, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  StudioClient, type StudioContentLane, type StudioInterruptList, type StudioInterruptResolved
} from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { EDITED_VALUE_WITHHELD } from "../content-lane/review-decision-view.js";
import { REVIEWER_NOTE_WITHHELD } from "../content-lane/reviewer-notes.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";

const INSTRUCTION = "Use the violet ledger for this refund.";
const ORIGINAL = { amount: 80 };
const EDITED = { amount: 25 };
const ECHO = "Model received: ";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(contentLane: StudioContentLane, kind: "tool" | "approval") {
  const modelInputs: unknown[] = [];
  const executions: Array<typeof ORIGINAL> = [];
  const refund = tool({
    name: "refund", description: "Refund an order", inputSchema: { amount: "number" },
    annotations: { approval: { mode: "always" } },
    execute({ amount }) { executions.push({ amount }); return { refunded: amount }; }
  });
  const model = functionModel({ id: "review-delivery-model", stream: true, respond: ({ messages }) => {
    if (kind === "approval") {
      const prompt = messages.at(-1)?.content;
      modelInputs.push(prompt);
      return ECHO + prompt;
    }
    const result = messages.findLast(({ role }) => role === "tool");
    if (result === undefined) return { content: "", toolCalls: [{ id: "refund-1", name: "refund", arguments: ORIGINAL }] };
    const payload = typeof result.content === "string" ? JSON.parse(result.content) : result.content;
    // This is the provider's actual input, not the message in a trace or Studio view.
    modelInputs.push({ toolCallId: result.toolCallId, payload, behind: messages.at(-1)?.content });
    return ECHO + (payload?.response ?? payload?.arguments?.amount);
  } });
  const desk = agent({ id: "desk", name: "Desk", instructions: "Handle refunds", model: model.id, tools: [refund], memory: false });
  const definition = defineWorkflow({ id: "desk", name: "Desk", ...(kind === "tool"
    ? { steps: [agentStep("answer", desk)] }
    : { steps: [approvalStep("review", { approvalId: "review", reason: "Check the refund." }),
        agentStep("answer", desk, { input: "Revise using {{nodes.review.response}}" })],
        edges: [workflowEdge("review", "answer", { condition: { path: "output.approved", equals: false } })] }) });
  const app = createOmega({ providers: [model], approveTool: studioApproveTool });
  const root = await mkdtemp(join(tmpdir(), "omega-studio-instruction-delivery-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ fixture: { workflow: definition.workflow, app, definition }, devStore, contentLane });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const { id: runId } = await client.run({ entry: "desk", input: "Refund the order." }, { background: true });
  const pending = async () => (await client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${runId}`))
    .interrupts.find((row) => row.kind === kind && row.status === "pending");
  await expect.poll(async () => (await pending())?.decisions, { timeout: 5_000 }).toContain("respond");
  const route = `/studio/v1/interrupts/${(await pending())!.id}/resolve`;
  return {
    client, devStore, executions, modelInputs, runId,
    resolve: (body: object) => client.send<StudioInterruptResolved>("POST", route, body)
  };
}

type Studio = Awaited<ReturnType<typeof start>>;
async function expectEcho(studio: Studio, resolved: StudioInterruptResolved, echo: string, kind: "tool" | "approval") {
  const finalOutput = kind === "tool" ? echo : expect.objectContaining({ content: echo });
  const view = await studio.client.getRun(studio.runId);
  for (const [surface, run] of [["resolve response", resolved.run], ["GET run", view]] as const) {
    expect(run.status, surface).toBe("succeeded");
    expect.soft(run.output, `${surface}: final output`).toEqual(finalOutput);
    expect.soft(run.steps.find((step) => step.nodeId === "answer" && step.status === "succeeded")?.output,
      `${surface}: answer step output`).toMatchObject({ content: echo });
  }
  // The durable Studio event projection is separate from Core's private execution checkpoints.
  const events = (await studio.devStore.runStore.events.list(studio.runId)).map(({ event }) => event);
  expect.soft(events.find((event) => event.kind === "workflow.finished"), "durable event: final output")
    .toMatchObject({ output: finalOutput });
  expect.soft(events.find((event) => event.kind === "workflow.step.finished" && event.nodeId === "answer"), "durable event: answer step output")
    .toMatchObject({ step: { output: { content: echo } } });
  const tree = await studio.client.send<unknown>("GET", `/studio/v1/runs/${studio.runId}/trace-tree`);
  expect.soft(JSON.stringify(tree), "trace tree: model echo").toContain(echo);
  if (echo.includes(REVIEWER_NOTE_WITHHELD)) {
    for (const [surface, copy] of Object.entries({ resolved, view, events, tree })) {
      expect.soft(JSON.stringify(copy), surface).not.toContain(INSTRUCTION);
    }
  }
}

describe.each(["off", "local"] as const)("Studio content capture %s", (lane) => {
  const visibleNote = lane === "off" ? REVIEWER_NOTE_WITHHELD : INSTRUCTION;

  it("delivers a tool Respond instruction to the next model request", async () => {
    const studio = await start(lane, "tool");
    const resolved = await studio.resolve({ decision: "respond", response: INSTRUCTION });
    expect.soft(studio.modelInputs, "provider input on the turn after Respond").toEqual([{
      toolCallId: "refund-1", payload: { approval: "responded", respondedBy: "reviewer", ran: false, note: expect.any(String), response: INSTRUCTION },
      behind: INSTRUCTION
    }]);
    expect(studio.executions).toEqual([]);
    expect.soft(resolved.interrupt.resolution?.response).toBe(visibleNote);
    expect.soft(resolved.receipt.detail.response).toBe(visibleNote);
    await expectEcho(studio, resolved, ECHO + visibleNote, "tool");
  }, 15_000);

  it("delivers the actual edited amount to both the tool and the next model request", async () => {
    const studio = await start(lane, "tool");
    const resolved = await studio.resolve({ decision: "approve", edits: EDITED });
    expect.soft(studio.modelInputs, "provider input on the turn after Edit").toEqual([{
      toolCallId: "refund-1", payload: { approval: "edited", arguments: EDITED, result: { refunded: EDITED.amount } },
      behind: expect.stringContaining(`What ran: refund ${JSON.stringify(EDITED)}.`)
    }]);
    expect(studio.executions).toEqual([EDITED]);
    const visibleEdits = lane === "off" ? { amount: EDITED_VALUE_WITHHELD } : EDITED;
    expect.soft(resolved.interrupt.resolution?.edits).toEqual(visibleEdits);
    expect.soft(resolved.receipt.detail.edits).toEqual(visibleEdits);
    // The decision and receipt mask edited arguments; the resulting model reply can still mention them.
    await expectEcho(studio, resolved, ECHO + EDITED.amount, "tool");
  }, 15_000);

  it("delivers a workflow Respond instruction to the downstream model request", async () => {
    const studio = await start(lane, "approval");
    const resolved = await studio.resolve({ decision: "respond", response: INSTRUCTION });
    expect.soft(studio.modelInputs, "downstream provider input after workflow Respond").toEqual([`Revise using ${INSTRUCTION}`]);
    expect.soft(resolved.run.steps.find((step) => step.nodeId === "review" && step.status === "succeeded")?.output)
      .toMatchObject({ responded: true, response: visibleNote });
    await expectEcho(studio, resolved, `${ECHO}Revise using ${visibleNote}`, "approval");
  }, 15_000);
});
