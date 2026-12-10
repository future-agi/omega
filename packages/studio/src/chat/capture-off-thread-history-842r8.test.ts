import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agent, createOmega, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  StudioClient, studioChatTurnOf, withStudioToken, type StudioChatView, type StudioContentLane,
  type StudioHistoryPage, type StudioInterrupt, type StudioInterruptList, type StudioInterruptResolved,
  type StudioNodeCalls, type StudioRunTrace, type StudioRunView
} from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { REVIEWER_NOTE_WITHHELD } from "../content-lane/reviewer-notes.js";
import type { StudioProject } from "../project/types.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";
import { loadChatAgentEntry } from "./agent-kind.js";

const POSTGRES_URL = process.env.OMEGA_TEST_POSTGRES_URL;
const INSTRUCTION = "INSTR-842r8-d7e5f6cf8a91";
const FIRST_MESSAGE = "Refund the order.";
const SECOND_MESSAGE = "Repeat your prior reply.";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(backend: "SQLite" | "Postgres", contentLane: StudioContentLane) {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-thread-history-842r8", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const schema = `omega_thread_history_${randomUUID().replaceAll("-", "")}`;
  const external = backend === "Postgres" ? await openStudioRunStoreUrl(POSTGRES_URL!, {
    schema, masks: { key: Buffer.alloc(32, 7), deployment: "thread-history-842r8" }
  }) : undefined;
  if (external !== undefined) cleanups.push(() => dropPostgresStudioRunStoreSchema(POSTGRES_URL!, schema), () => external.close());
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite"),
    ...(external === undefined ? {} : { runStore: external.store, runs: external.runs }) });
  cleanups.push(() => devStore.close());

  const secondInputs: unknown[] = [];
  const model = functionModel({ id: "thread-history-842r8", stream: true, respond: ({ messages }) => {
    const secondTurn = messages.findLast(({ role }) => role === "user")?.content === SECOND_MESSAGE;
    const answer = messages.findLast(({ role }) => role === "tool");
    if (!secondTurn && answer === undefined) return { content: "", toolCalls: [{ id: "refund-1", name: "refund", arguments: { amount: 25 } }] };
    const decision = messages.find(({ role, toolCallId }) => role === "tool" && toolCallId === "refund-1");
    const payload = typeof decision?.content === "string" ? JSON.parse(decision.content) as { response?: unknown } : undefined;
    // On turn 2 the note comes only from the prior reply, not a new decision or a fixture constant.
    const reference = secondTurn ? messages.find(({ role }) => role === "assistant")?.content : payload?.response;
    if (typeof reference !== "string") throw new Error("Missing reference in scripted model input");
    if (answer?.toolCallId !== "lookup-1") {
      if (secondTurn) secondInputs.push(messages);
      return { content: "", toolCalls: [{ id: "lookup-1", name: "lookup", arguments: { reference } }] };
    }
    return secondTurn ? `Follow-up: ${reference}` : String(reference);
  } });
  const refund = tool({ name: "refund", description: "Refund an order", inputSchema: { amount: "number" },
    annotations: { approval: { mode: "always" } }, execute() { throw new Error("Respond must not execute the tool"); } });
  // Trace spans and off-lane Calls omit prompts and replies but can carry a tool error.
  const lookup = tool({ name: "lookup", description: "Check the reference", inputSchema: { reference: "string" },
    annotations: { readOnly: true }, execute({ reference }) { throw new Error(`Unknown reference: ${reference}`); } });
  const desk = agent({ id: "desk", name: "Desk", model: model.id, instructions: "Handle refunds.", tools: [refund, lookup], memory: false });
  const app = createOmega({ providers: [model], agents: [desk], approveTool: studioApproveTool });
  const project: StudioProject = { name: "Thread history", root, source: "manifest", secretValues: [], entries: [{
    id: "desk", kind: "agent", label: "Desk", source: { module: "./desk.ts", export: "desk" },
    body: loadChatAgentEntry(desk, { module: { app }, where: "./desk.ts#desk" })
  }] };
  const server = await startStudioServer({ project, devStore, contentLane,
    ...(external?.masks === undefined ? {} : { sharedMasks: external.masks }) });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const replay = async (path: string) => {
    const response = await fetch(`${server.url}/studio/v1${path}`, withStudioToken(server.token, {
      headers: { "last-event-id": "0" }, signal: AbortSignal.timeout(10_000)
    }));
    expect(response.status, path).toBe(200);
    expect(response.headers.get("content-type"), path).toContain("text/event-stream");
    return response.text();
  };
  return { client, secondInputs, replay };
}

function expectNote(label: string, value: unknown, lane: StudioContentLane, turn: 1 | 2) {
  const bytes = JSON.stringify(value) ?? "";
  // Report one failure per surface even if the replacement is also absent.
  const actual = bytes.includes(INSTRUCTION) ? INSTRUCTION : bytes.includes(REVIEWER_NOTE_WITHHELD) ? REVIEWER_NOTE_WITHHELD : null;
  const check = turn === 1 ? expect : expect.soft;
  check(actual, `turn ${turn}: ${label}`).toBe(lane === "off" ? REVIEWER_NOTE_WITHHELD : INSTRUCTION);
}

async function assertViews(fixture: Awaited<ReturnType<typeof setup>>, lane: StudioContentLane, threadId: string, runId: string, turn: 1 | 2) {
  const { client, replay } = fixture;
  const runPath = `/studio/v1/runs/${runId}`;
  const threadPath = `/studio/v1/threads/${threadId}`;
  const run = await client.send<StudioRunView>("GET", runPath);
  const requested = await client.send<StudioRunView>("GET", `${runPath}?include=request`);
  const requestTurn = studioChatTurnOf(requested.request?.input);
  expect(requestTurn?.message).toBe(turn === 1 ? FIRST_MESSAGE : SECOND_MESSAGE);
  if (turn === 1) expect(requestTurn?.history).toEqual([]);
  else expectNote("GET /runs/:id?include=request (request history)", requestTurn?.history, lane, turn);

  const events = await replay(`/runs/${runId}/stream`);
  expect(events).toContain("event: workflow.finished");
  expect(events).toContain("event: studio.replayed");
  const modeEvents = await replay(`/runs/${runId}/stream?streamMode=events`);
  expect(modeEvents).toContain("workflow.finished");
  const trace = await client.send<StudioRunTrace>("GET", `${runPath}/trace`);
  expect(trace.spans).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "tool", name: "lookup", status: "failed" })]));
  const calls = await client.send<StudioNodeCalls>("GET", `${runPath}/calls?nodeId=desk`);
  expect(calls.calls).toEqual(expect.arrayContaining([expect.objectContaining({
    kind: "tool", call: expect.objectContaining({ toolName: "lookup", status: "failed" })
  })]));

  const chat = await client.send<StudioChatView>("GET", `${threadPath}/chat`);
  expect(chat.transcript.at(-1)).toMatchObject({ role: "agent", runId });
  const history = await client.send<StudioHistoryPage>("GET", `${threadPath}/history`);
  const postedHistory = await client.send<StudioHistoryPage>("POST", `${threadPath}/history`, {});
  const headCheckpoints = (page: StudioHistoryPage) => page.items.filter((item) => item.runId === runId);
  expect(headCheckpoints(history).length).toBeGreaterThan(0);
  expect(headCheckpoints(postedHistory).length).toBeGreaterThan(0);
  const list = new URLSearchParams({ ids: threadId, extract: JSON.stringify({ input: "input", reply: "nodes.final" }) });
  const surfaces = {
    "GET /runs/:id": run,
    "GET /runs/:id?include=request (whole response)": requested,
    "GET /runs/:id/stream": events,
    "GET /runs/:id/stream?streamMode=events": modeEvents,
    "GET /runs/:id/trace": trace,
    "GET /runs/:id/calls?nodeId=desk": calls,
    "GET /runs/:id/trace-tree": await client.send("GET", `${runPath}/trace-tree`),
    "GET /threads/:id/chat": chat,
    "GET /threads/:id/state": await client.send("GET", `${threadPath}/state`),
    "GET /threads/:id/history (current turn)": headCheckpoints(history),
    "POST /threads/:id/history (current turn)": headCheckpoints(postedHistory),
    "GET /threads?extract=…": await client.send("GET", `/studio/v1/threads?${list}`)
  };
  for (const [label, value] of Object.entries(surfaces)) expectNote(label, value, lane, turn);
}

for (const backend of ["SQLite", "Postgres"] as const) {
  describe.skipIf(backend === "Postgres" && !POSTGRES_URL)(`${backend} chat reviewer-note history`, () => {
    it.each(["off", "local"] as const)("projects the %s content lane across two turns without masking model input", async (lane) => {
      const fixture = await setup(backend, lane);
      const { client, secondInputs } = fixture;
      const thread = await client.createThread({ entryId: "desk" });
      const first = await client.sendChatMessage(thread.id, { message: FIRST_MESSAGE }, { background: true });
      let pending: StudioInterrupt | undefined;
      await expect.poll(async () => {
        const { interrupts } = await client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${first.id}`);
        pending = interrupts.find(({ kind, status }) => kind === "tool" && status === "pending");
        return pending?.decisions;
      }, { timeout: 10_000 }).toContain("respond");
      const resolved = await client.send<StudioInterruptResolved>("POST", `/studio/v1/interrupts/${pending!.id}/resolve`,
        { decision: "respond", response: INSTRUCTION }, { "idempotency-key": "respond-thread-history" });
      expect(resolved.run).toMatchObject({ status: "succeeded", output: lane === "off" ? REVIEWER_NOTE_WITHHELD : INSTRUCTION });
      await assertViews(fixture, lane, thread.id, first.id, 1);

      const second = await client.sendChatMessage(thread.id, { message: SECOND_MESSAGE });
      expect(second.status).toBe("succeeded");
      expect(secondInputs).toEqual([expect.arrayContaining([expect.objectContaining({ role: "assistant", content: INSTRUCTION })])]);
      await assertViews(fixture, lane, thread.id, second.id, 2);
    }, 30_000);
  });
}
