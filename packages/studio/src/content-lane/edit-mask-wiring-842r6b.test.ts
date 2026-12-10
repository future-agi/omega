import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, agentStep, createOmega, defineWorkflow, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  StudioClient, type StudioInterrupt, type StudioInterruptEvent, type StudioInterruptList,
  type StudioInterruptResolved, type StudioReceiptList
} from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";
import { EDITED_VALUE_WITHHELD } from "./review-decision-view.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("with capture off, withholds only the changed tool argument and still applies the edit", async () => {
  const original = { order: "A-1042", amount: 25 };
  const edited = { ...original, amount: 47 };
  const received: unknown[] = [];
  const refund = tool({
    name: "refund", description: "Refund an order", inputSchema: { order: "string", amount: "number" },
    annotations: { approval: { mode: "always" } },
    execute({ order, amount }) { received.push({ order, amount }); return { refunded: true }; }
  });
  const model = functionModel({ id: "edit-mask-model", respond: (_request, { call }) => call === 1
    ? { content: "", toolCalls: [{ id: "refund-1", name: "refund", arguments: original }] } : "Done." });
  const desk = agent({ id: "desk", name: "Desk", instructions: "Handle refunds", model: model.id, tools: [refund], memory: false });
  const definition = defineWorkflow({ id: "desk", name: "Desk", steps: [agentStep("refund", desk)] });
  const app = createOmega({ providers: [model], approveTool: studioApproveTool });
  const root = await mkdtemp(join(tmpdir(), "omega-studio-edit-mask-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ fixture: { workflow: definition.workflow, app, definition }, devStore, contentLane: "off" });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const { id: runId } = await client.run({ entry: "desk", input: "Refund the order." }, { background: true });
  const pending = async () => (await client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`))
    .interrupts.find(({ kind }) => kind === "tool");
  await expect.poll(async () => (await pending())?.input, { timeout: 5_000 }).toEqual(original);
  const route = `/studio/v1/interrupts/${encodeURIComponent((await pending())!.id)}`;
  const resolve = () => client.send<StudioInterruptResolved>("POST", `${route}/resolve`, { decision: "approve", edits: edited },
    { "idempotency-key": "edit-refund-amount" });
  const result = await resolve();
  expect(result.run.status).toBe("succeeded");
  expect(received).toEqual([edited]);

  const maskedEdits = { ...original, amount: EDITED_VALUE_WITHHELD };
  const receiptEdits = { amount: EDITED_VALUE_WITHHELD };
  const row = await client.send<StudioInterrupt>("GET", route);
  expect.soft(row.resolution?.edits).toEqual(maskedEdits);
  const { receipts } = await client.send<StudioReceiptList>("GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`);
  const detail = receipts.find((receipt) => receipt.id === result.receipt.id)?.detail;
  expect.soft(detail?.editsWithheld).toBe(true);
  expect.soft(detail?.edits).toEqual(receiptEdits);
  const replay = await resolve();
  expect.soft(replay.interrupt.resolution?.edits).toEqual(maskedEdits);
  expect.soft(replay.receipt.detail.edits).toEqual(receiptEdits);
  expect(received).toEqual([edited]);

  let event: StudioInterruptEvent | undefined;
  const stream = client.openStream("/studio/v1/interrupts/stream", { onFrame: (frame) => {
    if (frame.event === "interrupt.resolved") event = JSON.parse(frame.data) as StudioInterruptEvent;
  } }, true);
  cleanups.push(() => stream.close());
  await expect.poll(() => event, { timeout: 5_000 }).toBeDefined();
  expect(event?.interrupt.resolution?.edits).toEqual(maskedEdits);
}, 30_000);
