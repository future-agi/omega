import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, agentStep, approvalStep, createOmega, defineWorkflow, tool, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  StudioClient, type StudioContentLane, type StudioInterrupt, type StudioInterruptList,
  type StudioInterruptResolved, type StudioReceiptList
} from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { EDITED_VALUE_WITHHELD } from "../content-lane/review-decision-view.js";
import { REVIEWER_NOTE_WITHHELD } from "../content-lane/reviewer-notes.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startToolFixture(contentLane: StudioContentLane) {
  const original = { order: "A-1001", amount: 80 };
  const received: Array<{ order: string; amount: number }> = [];
  const refund = tool({
    name: "refund",
    description: "Refund an order",
    inputSchema: {
      type: "object",
      properties: {
        order: { type: "string" },
        amount: { type: "number", minimum: 1, maximum: 100 }
      },
      required: ["order", "amount"],
      additionalProperties: false
    },
    annotations: { approval: { mode: "always" } },
    execute(args) {
      const input = args as { order: string; amount: number };
      received.push(input);
      return { refunded: input.amount, order: input.order };
    }
  });
  const model = functionModel({
    id: "numeric-edit-tool-model",
    respond: (_req, { call }) => call === 1
      ? { content: "", toolCalls: [{ id: "refund-1", name: "refund", arguments: original }] }
      : "Refund completed."
  });
  const desk = agent({ id: "desk", name: "Desk", instructions: "Handle refunds", model: model.id, tools: [refund], memory: false });
  const definition = defineWorkflow({ id: "desk", name: "Desk", steps: [agentStep("refund", desk)] });
  const app = createOmega({ providers: [model], approveTool: studioApproveTool });
  const root = await mkdtemp(join(tmpdir(), "omega-studio-numeric-edit-tool-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ fixture: { workflow: definition.workflow, app, definition }, devStore, contentLane });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const { id: runId } = await client.run({ entry: "desk", input: "Refund A-1001." }, { background: true });
  const pending = async () => (await client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`))
    .interrupts.find((item) => item.kind === "tool" && item.status === "pending");
  await expect.poll(async () => (await pending())?.input, { timeout: 5_000 }).toEqual(original);
  const interrupt = (await pending())!;
  return { client, interrupt, received, runId, original };
}

async function startApprovalFixture(contentLane: StudioContentLane) {
  const original = { order: "A-1001", amount: 80 };
  const model = functionModel({ id: "numeric-edit-approval-model", respond: () => "Done." });
  const desk = agent({ id: "desk", name: "Desk", instructions: "Finish", model: model.id, tools: [], memory: false });
  const definition = defineWorkflow({
    id: "refund-flow",
    name: "Refund Flow",
    steps: [
      approvalStep("review", {
        approvalId: "review",
        reason: "Approve the refund amount.",
        inputSchema: {
          type: "object",
          properties: {
            order: { type: "string" },
            amount: { type: "number", minimum: 1, maximum: 100 }
          },
          required: ["order", "amount"],
          additionalProperties: false
        }
      }),
      agentStep("finish", desk)
    ],
    edges: [workflowEdge("review", "finish")]
  });
  const app = createOmega({ providers: [model] });
  const root = await mkdtemp(join(tmpdir(), "omega-studio-numeric-edit-approval-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ fixture: { workflow: definition.workflow, app, definition }, devStore, contentLane });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const run = await client.run({ entry: "refund-flow", input: original });
  expect(run.status).toBe("waiting");
  const list = await client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${encodeURIComponent(run.id)}`);
  const interrupt = list.interrupts.find((item) => item.kind === "approval" && item.status === "pending")!;
  return { client, interrupt, runId: run.id, original };
}

describe("resolve HTTP response numeric edited value labeling", () => {
  it.each(["tool", "approval"] as const)("returns the numeric edited value under local capture for a %s interrupt", async (kind) => {
    const f = kind === "tool" ? await startToolFixture("local") : await startApprovalFixture("local");
    const edited = { order: "A-1001", amount: 25 };
    const route = `/studio/v1/interrupts/${encodeURIComponent(f.interrupt.id)}`;
    const resolved = await f.client.send<StudioInterruptResolved>("POST", `${route}/resolve`, {
      decision: "approve",
      edits: edited,
      reason: "Lowered to policy cap"
    });
    expect(resolved.run.status).toBe("succeeded");
    expect(resolved.interrupt.resolution?.edits).toEqual(edited);
    expect(typeof resolved.interrupt.resolution?.edits?.amount).toBe("number");
    expect(resolved.interrupt.resolution?.edits?.amount).toBe(25);
    expect(resolved.receipt.detail.edits).toEqual(edited);
    expect(resolved.interrupt.resolution?.reason).toBe("Lowered to policy cap");
    expect(JSON.stringify(resolved)).not.toContain(REVIEWER_NOTE_WITHHELD);
    const read = await f.client.send<StudioInterrupt>("GET", route);
    expect(read.resolution?.edits).toEqual(edited);
    if ("received" in f) {
      expect(f.received).toMatchObject([edited]);
      expect(typeof f.received[0]?.amount).toBe("number");
    }
  }, 20_000);

  it.each(["tool", "approval"] as const)("uses EDITED_VALUE_WITHHELD for edited values and REVIEWER_NOTE_WITHHELD only for the reviewer note under capture off (%s)", async (kind) => {
    const f = kind === "tool" ? await startToolFixture("off") : await startApprovalFixture("off");
    const edited = { order: "A-1001", amount: 25 };
    const route = `/studio/v1/interrupts/${encodeURIComponent(f.interrupt.id)}`;
    const resolve = () => f.client.send<StudioInterruptResolved>("POST", `${route}/resolve`, {
      decision: "approve",
      edits: edited,
      reason: "Lowered to policy cap"
    }, { "idempotency-key": `numeric-edit-off-${kind}` });
    const resolved = await resolve();
    expect(resolved.run.status).toBe("succeeded");
    expect(resolved.interrupt.resolution?.edits).toEqual({ order: "A-1001", amount: EDITED_VALUE_WITHHELD });
    expect(resolved.interrupt.resolution?.edits?.amount).not.toBe(REVIEWER_NOTE_WITHHELD);
    expect(resolved.interrupt.resolution?.reason).toBe(REVIEWER_NOTE_WITHHELD);
    expect(resolved.receipt.detail.edits).toEqual({ amount: EDITED_VALUE_WITHHELD });
    expect(resolved.receipt.detail.editsWithheld).toBe(true);
    expect(resolved.receipt.detail.reason).toBe(REVIEWER_NOTE_WITHHELD);

    const read = await f.client.send<StudioInterrupt>("GET", route);
    expect(read.resolution?.edits).toEqual({ order: "A-1001", amount: EDITED_VALUE_WITHHELD });
    expect(read.resolution?.reason).toBe(REVIEWER_NOTE_WITHHELD);

    const { receipts } = await f.client.send<StudioReceiptList>("GET", `/studio/v1/receipts?runId=${encodeURIComponent(f.runId)}`);
    const entry = receipts.find((receipt) => receipt.id === resolved.receipt.id);
    expect(entry?.detail.edits).toEqual({ amount: EDITED_VALUE_WITHHELD });
    expect(entry?.detail.editsWithheld).toBe(true);
    expect(entry?.detail.reason).toBe(REVIEWER_NOTE_WITHHELD);

    const replay = await resolve();
    expect(replay.interrupt.resolution?.edits).toEqual({ order: "A-1001", amount: EDITED_VALUE_WITHHELD });
    expect(replay.receipt.detail.edits).toEqual({ amount: EDITED_VALUE_WITHHELD });
    expect(replay.interrupt.resolution?.reason).toBe(REVIEWER_NOTE_WITHHELD);

    if ("received" in f) {
      expect(f.received).toMatchObject([edited]);
      expect(typeof f.received[0]?.amount).toBe("number");
    }
  }, 20_000);
});
