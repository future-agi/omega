// A batch that refuses names the question it refuses on, so a page can say which of several answers needs work; the batch
// stays all or none, and the waits it resolves carry no deadline fallback afterwards.
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { StudioClient, listInterrupts, resolveInterrupt, type StudioInterrupt, type StudioReceiptList } from "@omega/studio-protocol/client";
import { startStudioServer, type StudioServerHandle } from "../server.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const servers: StudioServerHandle[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(servers.splice(0).map((server) => server.close())); });

async function setup(expiresAfterMs = 60_000) {
  const workflow: AgentWorkflow = {
    id: "batch", name: "Batch decisions", entryNodeIds: ["left", "right"], nodes: [
      { id: "left", kind: "wait", config: { resumeKey: "left-answer", answerSchema: { type: "string" } } },
      { id: "right", kind: "wait", config: { resumeKey: "right-answer", expiresAfterMs, onExpire: { value: "fallback" }, answerSchema: { type: "string" } } }
    ], edges: []
  };
  const store = new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow } });
  servers.push(server);
  const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
  const run = await client.send<{ id: string; status: string }>("POST", "/studio/v1/runs", { input: "question" });
  const rows = (await listInterrupts(client, { runId: run.id })).interrupts;
  expect(rows).toHaveLength(2);
  return { client, server, store, runId: run.id, rows };
}
const post = (server: StudioServerHandle, body: unknown) => fetch(`${server.url}/studio/v1/interrupts/resolve`, {
  method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body)
});
const answers = (rows: readonly StudioInterrupt[]) => rows.map((row) => ({ interruptId: row.id, decision: "answer", answer: `${row.nodeId} value` }));
const receipts = (client: StudioClient, runId: string) => client.send<StudioReceiptList>("GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`);

describe("a refused batch names the question", () => {
  it("an answer that breaks its schema names its interrupt, and nothing is applied", async () => {
    const { server, client, store, runId, rows } = await setup();
    const before = await store.get(runId);
    const body = answers(rows).map((item, index) => index === 1 ? { ...item, answer: 42 } : item);
    const response = await post(server, { resolutions: body });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_answer", details: { interruptId: rows[1]!.id } } });
    expect(await store.get(runId)).toEqual(before);
    expect((await receipts(client, runId)).receipts).toHaveLength(1);
    expect((await listInterrupts(client, { runId })).interrupts).toHaveLength(2);
  });

  it("a wait another decision already answered names that interrupt in the refusal", async () => {
    const { server, client, store, runId, rows } = await setup();
    await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "already" });
    const before = await store.get(runId);
    const chain = await receipts(client, runId);
    const response = await post(server, { resolutions: answers(rows) });
    expect(response.status).toBe(409);
    const error = ((await response.json()) as { error: { code: string; message: string; details?: { interruptId?: string } } }).error;
    expect(error.code).toBe("invalid_interrupt_batch");
    expect(error.details?.interruptId).toBe(rows[0]!.id);
    expect(error.message).toContain(rows[0]!.nodeId);
    expect(await store.get(runId)).toEqual(before);
    expect(await receipts(client, runId)).toEqual(chain);
  });

  it("an id the batch does not know is named", async () => {
    const { server, rows } = await setup();
    const body = answers(rows).map((item, index) => index === 1 ? { ...item, interruptId: "not-present" } : item);
    const response = await post(server, { resolutions: body });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_interrupt_batch", details: { interruptId: "not-present" } } });
  });
});

describe("a batch clears the waits it resolves", () => {
  it("the expiring wait gets no fallback after its deadline passes", async () => {
    const { client, store, runId, rows } = await setup(40);
    const result = await client.resolveInterrupts({ resolutions: answers(rows) as never });
    expect(result.receipts).toHaveLength(2);
    const deadline = Date.parse(rows.find((row) => row.nodeId === "right")!.expiresAt!);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 60));
    const record = (await store.get(runId))!;
    expect(record.status).toBe("succeeded");
    expect(record.run.steps.filter((step) => step.nodeId === "right").at(-1)!.output).toMatchObject({ resumed: true, value: "right value" });
    expect((await listInterrupts(client, { runId })).interrupts).toHaveLength(0);
    expect((await receipts(client, runId)).receipts).toHaveLength(3);
  });
});
