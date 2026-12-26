import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import {
  StudioClient, listInterrupts, resolveInterrupt, resolveInterrupts, type StudioInterrupt, type StudioInterruptsResolveRequest,
  type StudioInterruptsResolved, type StudioReceiptList
} from "@omega/studio-protocol/client";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import * as execution from "../run-execution.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const servers: StudioServerHandle[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(servers.splice(0).map((server) => server.close())); });

async function setup(mixed = false, expiresAfterMs = 60_000) {
  const workflow: AgentWorkflow = {
    id: "batch", name: "Batch decisions", entryNodeIds: ["left", "right"], nodes: [
      mixed ? { id: "left", kind: "approval", config: { approvalId: "signoff", input: { euro: 5 } } }
        : { id: "left", kind: "wait", config: { resumeKey: "left-answer", answerSchema: { type: "string" } } },
      { id: "right", kind: "wait", config: {
        resumeKey: "right-answer", expiresAfterMs, onExpire: { value: "fallback" }, answerSchema: { type: "string" }
      } }
    ], edges: []
  };
  const store = new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow } });
  servers.push(server);
  const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
  const waiting = async () => {
    const run = await client.send<{ id: string; status: string }>("POST", "/studio/v1/runs", { input: "question" });
    expect(run.status).toBe("waiting");
    const rows = (await listInterrupts(client, { runId: run.id })).interrupts;
    expect(rows).toHaveLength(2);
    return { runId: run.id, rows };
  };
  return { client, server, store, waiting, ...await waiting() };
}
const requestOf = (rows: readonly StudioInterrupt[]): StudioInterruptsResolveRequest => ({ resolutions: rows.map((row) => (
  row.kind === "approval" ? { interruptId: row.id, decision: "approve", reason: "Checked together" }
    : { interruptId: row.id, decision: "answer", answer: `${row.nodeId} value` }
)) });
const receipts = (client: StudioClient, runId: string) => client.send<StudioReceiptList>("GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`);
const raw = (server: StudioServerHandle, body: unknown, headers: Record<string, string> = {}) => fetch(`${server.url}/studio/v1/interrupts/resolve`, {
  method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body)
});

describe("batch interrupt resolution", () => {
  it("answers two waits in one resume after the sibling deadline, without either fallback", async () => {
    const { client, store, runId, rows } = await setup(false, 20);
    const deadline = Date.parse(rows.find((row) => row.nodeId === "right")!.expiresAt!);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 10));
    expect(Date.now()).toBeGreaterThan(deadline);
    const starts = vi.spyOn(execution, "startStudioExecution");
    const result = await resolveInterrupts(client, requestOf(rows));
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![1].kind).toBe("resume");
    expect(result.receipts.map((receipt) => receipt.interruptId)).toEqual(rows.map((row) => row.id));
    const record = (await store.get(runId))!;
    expect(record.status).toBe("succeeded");
    expect(record.input.metadata?.workflowResumes).toEqual({ "left-answer": "left value", "right-answer": "right value" });
    for (const nodeId of ["left", "right"]) {
      const step = record.run.steps.filter((item) => item.nodeId === nodeId).at(-1)!;
      expect(step.output).toMatchObject({ resumed: true, value: `${nodeId} value` });
      expect(step.output).not.toHaveProperty("expired", true);
    }
  });

  it("leaves no question behind that nobody can answer when a second answer meets the run on its way", async () => {
    const { client, store, rows, runId } = await setup(true);
    const [signoff, question] = [rows.find((row) => row.kind === "approval")!, rows.find((row) => row.kind === "wait")!];
    // The refused answer ends after the run has stopped again and its questions were read: a decision that has its question
    // reads the run late here.
    const get = store.get.bind(store);
    vi.spyOn(store, "get").mockImplementation(async (id) => {
      const stack = new Error().stack ?? "";
      const decides = stack.includes("/interrupts/decisions.") && !/syncRun|StudioDecisions\.resolve/.test(stack);
      const record = await get(id);
      if (decides) await new Promise((resolve) => setTimeout(resolve, 80));
      return record;
    });
    const first = resolveInterrupt(client, question.id, { decision: "answer", answer: "right value" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(resolveInterrupt(client, signoff.id, { decision: "approve" })).rejects.toMatchObject({ status: 409 });
    await first;
    // The question that is left is asked anew, once, and takes its answer.
    const { interrupts } = await listInterrupts(client, { runId });
    expect(interrupts.map((row) => [row.nodeId, row.id === signoff.id])).toEqual([["left", false]]);
    await resolveInterrupt(client, interrupts[0]!.id, { decision: "approve" });
    expect((await client.join(runId)).status).toBe("succeeded");
  });

  it("merges approval and wait bags in one resume, leaving ordered actor-bound chain receipts", async () => {
    const { client, store, rows, runId } = await setup(true);
    const request = requestOf([...rows].reverse());
    const result = await client.resolveInterrupts(request);
    expect(result.receipts.map((receipt) => receipt.interruptId)).toEqual(request.resolutions.map((item) => item.interruptId));
    expect(result.receipts).toHaveLength(2);
    for (const receipt of result.receipts) expect(receipt).toMatchObject({ actor: "local", action: "interrupt.resolve", operationId: "resolveInterrupts", runId });
    expect(result.receipts[1]!.previousHash).toBe(result.receipts[0]!.hash);
    expect((await store.get(runId))!.input.metadata).toMatchObject({
      workflowApprovals: { signoff: { approved: true, reason: "Checked together" } }, workflowResumes: { "right-answer": "right value" }
    });
    expect((await receipts(client, runId)).receipts).toHaveLength(3);
    expect(await client.send("POST", "/studio/v1/receipts/verify", {})).toMatchObject({ ok: true, length: 3 });
    for (const row of rows) {
      const stored = await client.send<StudioInterrupt>("GET", `/studio/v1/interrupts/${encodeURIComponent(row.id)}`);
      expect(stored.resolution?.receiptId).toBe(result.receipts.find((receipt) => receipt.interruptId === row.id)!.id);
    }
  });

  it.each(["another run", "closed", "duplicate", "invalid answer", "unknown", "stale checkpoint"] as const)(
    "refuses %s without applying any decision or adding receipts", async (scenario) => {
      const { client, server, store, rows, runId, waiting } = await setup();
      let request = requestOf(rows);
      if (scenario === "another run") {
        const other = await waiting();
        request = requestOf([rows[0]!, other.rows[0]!]);
      }
      if (scenario === "closed") await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "already" });
      if (scenario === "duplicate") request = requestOf([rows[0]!, rows[0]!]);
      if (scenario === "invalid answer") request = { resolutions: [request.resolutions[0]!, { ...request.resolutions[1]!, answer: 42 }] };
      if (scenario === "unknown") request = { resolutions: [request.resolutions[0]!, { ...request.resolutions[1]!, interruptId: "not-present" }] };
      if (scenario === "stale checkpoint") {
        const record = (await store.get(runId))!;
        const last = record.run.checkpoints.at(-1)!;
        await store.save({ ...record, run: { ...record.run, checkpoints: [...record.run.checkpoints.slice(0, -1), { ...last, id: `${last.id}-new` }] } });
      }
      const before = await store.get(runId);
      const chainBefore = await receipts(client, runId);
      const interruptsBefore = await listInterrupts(client, { runId, status: "all" });
      const response = await raw(server, request);
      expect(response.status).toBe(scenario === "duplicate" || scenario === "invalid answer" ? 422 : 409);
      expect(await response.json()).toMatchObject({ error: { code: scenario === "invalid answer" ? "invalid_answer" : "invalid_interrupt_batch" } });
      expect(await store.get(runId)).toEqual(before);
      expect(await receipts(client, runId)).toEqual(chainBefore);
      expect(await listInterrupts(client, { runId, status: "all" })).toEqual(interruptsBefore);
    }
  );

  it("replays the exact receipts without a second resume and rejects a changed keyed body", async () => {
    const { client, server, rows, runId } = await setup();
    const request = requestOf(rows);
    const starts = vi.spyOn(execution, "startStudioExecution");
    const headers = { "idempotency-key": "batch-replay" };
    const first = await raw(server, request, headers);
    expect(first.status).toBe(200);
    const result = await first.json() as StudioInterruptsResolved;
    const replay = await raw(server, request, headers);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.headers.get("studio-receipt-id")).toBe(result.receipts[0]!.id);
    expect(await replay.json()).toEqual(result);
    expect(starts).toHaveBeenCalledTimes(1);
    expect((await receipts(client, runId)).receipts).toHaveLength(3);
    expect((await raw(server, { resolutions: [...request.resolutions].reverse() }, headers)).status).toBe(422);
  });

  it("supports respond-async and has one winner for overlapping batches", async () => {
    const { server, client, rows, runId } = await setup();
    const request = requestOf(rows);
    const responses = await Promise.all([raw(server, request, { prefer: "respond-async" }), raw(server, request, { prefer: "respond-async" })]);
    expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
    expect((await responses.find((response) => response.status === 202)!.json() as StudioInterruptsResolved).receipts).toHaveLength(2);
    expect((await receipts(client, runId)).receipts).toHaveLength(3);
  });

  it.each([{}, { resolutions: [] }, { resolutions: [null] }, { resolutions: [{ decision: "answer", answer: 1 }] }])(
    "refuses malformed batch %j before deciding", async (body) => {
      const { server, client, runId } = await setup();
      expect((await raw(server, body)).status).toBe(400);
      expect((await listInterrupts(client, { runId })).interrupts).toHaveLength(2);
      expect((await receipts(client, runId)).receipts).toHaveLength(1);
    }
  );
});
