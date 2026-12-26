import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agent, createOmega, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, withStudioToken, type StudioContentLane, type StudioInterruptList, type StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { StudioLocalTrace } from "../calls/local-trace.js";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import type { StudioProject } from "../project/types.js";
import { openPostgresPool } from "../runs/postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";
import { REVIEWER_NOTE_WITHHELD } from "./reviewer-notes.js";

const POSTGRES = process.env.OMEGA_TEST_POSTGRES_URL;
const INSTRUCTION = 'Reviewer packet "blue" r8-47c2';
const PRIVATE_REASON = "private reviewer reason r8-051b";
const FIRST = "Ask the reviewer for a packet";
const FOLLOW_UP = `Look up the earlier packet; context: ${PRIVATE_REASON}`;
const CONTROL = `Ordinary text on a separate thread: ${INSTRUCTION}`;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(external: boolean) {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-thread-mask-842r8", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(join(fixtures, "fixture-")), location = join(root, "studio.sqlite");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const schema = `omega_thread_mask_${randomUUID().replaceAll("-", "")}`;
  const remote = external ? await openStudioRunStoreUrl(POSTGRES!, { schema, masks: { key: Buffer.alloc(32, 3), deployment: "thread-mask-842r8" } }) : undefined;
  const sql = external ? await openPostgresPool(POSTGRES!, schema, 1) : undefined;
  if (remote !== undefined) cleanups.push(() => dropPostgresStudioRunStoreSchema(POSTGRES!, schema), () => remote.close(), async () => { await sql!.end(); });
  const store = await StudioDevStore.open({ location, ...(remote === undefined ? {} : { runStore: remote.store, runs: remote.runs }) });
  cleanups.push(() => store.close());
  const prompts: unknown[] = [];
  const model = functionModel({ id: "mask-regression-model", stream: true, respond: ({ messages }) => {
    const user = messages.findLast((message) => message.role === "user" && message.metadata?.omegaApproval === undefined)?.content;
    const answer = messages.findLast((message) => message.role === "tool");
    if (user === FIRST) {
      if (answer === undefined) return { content: "", toolCalls: [{ id: "packet", name: "packet", arguments: {} }] };
      return (JSON.parse(String(answer.content)) as { response: string }).response;
    }
    if (user === FOLLOW_UP) {
      const prior = messages.find((message) => message.role === "assistant")?.content;
      if (answer === undefined) {
        prompts.push(prior);
        return { content: "", toolCalls: [{ id: "lookup", name: "lookup", arguments: { query: `${prior} (${PRIVATE_REASON})` } }] };
      }
      return `Retrieved: ${prior} (${PRIVATE_REASON})`;
    }
    return String(user);
  } });
  const packet = tool({ name: "packet", description: "Fetch a packet", inputSchema: {}, annotations: { approval: { mode: "always" } },
    execute() { throw new Error("A Respond decision must not execute the tool"); } });
  const lookup = tool({ name: "lookup", description: "Look up a packet", inputSchema: { query: "string" }, annotations: { readOnly: true },
    execute({ query }) { throw new Error(`Packet lookup failed: ${query}`); } });
  const desk = agent({ id: "desk", name: "Desk", model: model.id, instructions: "Find packets.", memory: false, tools: [packet, lookup] });
  const app = createOmega({ providers: [model], agents: [desk], approveTool: studioApproveTool });
  const project: StudioProject = { name: "Thread mask", root, source: "manifest", secretValues: [], entries: [{
    id: "desk", kind: "agent", label: "Desk", source: { module: "./desk.ts", export: "desk" }, body: loadChatAgentEntry(desk, { module: { app }, where: "./desk.ts#desk" })
  }] };

  const start = async (contentLane: StudioContentLane) => {
    const server = await startStudioServer({ project, devStore: store, contentLane, ...(remote?.masks === undefined ? {} : { sharedMasks: remote.masks }) });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const get = async (path: string, headers?: HeadersInit) => {
      const response = await fetch(`${server.url}/studio/v1${path}`, withStudioToken(server.token, { ...(headers === undefined ? {} : { headers }), signal: AbortSignal.timeout(10_000) }));
      const bytes = await response.text();
      expect(response.status, `${path}: ${bytes}`).toBe(200);
      return bytes;
    };
    return { server, client, get };
  };
  const rawEvents = async (runId: string): Promise<readonly string[]> => {
    const rows = sql === undefined ? store.sqlite.prepare("SELECT event_json FROM studio_run_events WHERE run_id = ? ORDER BY seq").all(runId)
      : (await sql.query("SELECT event_json FROM studio_run_events WHERE run_id = $1 ORDER BY seq", [runId])).rows;
    return rows.map((row) => String(row.event_json));
  };
  return { start, rawEvents, store, prompts, trace: StudioLocalTrace.forStore(location) };
}

async function reviewedTurn(client: StudioClient, threadId: string) {
  const first = await client.sendChatMessage(threadId, { message: FIRST }, { background: true });
  const path = `/studio/v1/interrupts?runId=${first.id}`;
  const pending = async () => (await client.send<StudioInterruptList>("GET", path)).interrupts.find(({ kind }) => kind === "tool");
  await expect.poll(async () => (await pending())?.decisions, { timeout: 10_000 }).toContain("respond");
  const resolve = () => client.send<{ run: StudioRunView }>("POST", `/studio/v1/interrupts/${interruptId}/resolve`,
    { decision: "respond", response: INSTRUCTION, reason: PRIVATE_REASON }, { "idempotency-key": "packet-instruction" });
  const interruptId = (await pending())!.id;
  expect((await resolve()).run.status).toBe("succeeded");
  return { first, interruptId, resolve };
}

function masked(bytes: string, surface: string) {
  expect(bytes, surface).toContain(REVIEWER_NOTE_WITHHELD);
  expect(bytes, surface).not.toContain(JSON.stringify(INSTRUCTION).slice(1, -1));
  expect(bytes, surface).not.toContain(INSTRUCTION);
  expect(bytes, surface).not.toContain(PRIVATE_REASON);
}

for (const external of [false, true]) {
  describe.skipIf(external && POSTGRES === undefined)(external ? "Postgres thread mask" : "SQLite thread mask", () => {
    it("masks historical reads and independent copies without rewriting stored events", async () => {
      const h = await fixture(external), local = await h.start("local");
      const thread = await local.client.createThread({ entryId: "desk" });
      const { first, interruptId } = await reviewedTurn(local.client, thread.id);
      const second = await local.client.sendChatMessage(thread.id, { message: FOLLOW_UP });
      const control = await local.client.createThread({ entryId: "desk" });
      const plain = await local.client.sendChatMessage(control.id, { message: CONTROL });
      const controlPaths = [`/runs/${plain.id}?include=request`, `/threads/${control.id}/history`, `/runs/${plain.id}/test-row?nodeId=desk`];
      const plainLocal = await Promise.all(controlPaths.map((path) => local.get(path)));
      const bytes = await h.rawEvents(second.id);
      expect(bytes.join("\n")).toContain(PRIVATE_REASON);
      expect(bytes.join("\n")).toContain(JSON.stringify(INSTRUCTION).slice(1, -1));
      expect(JSON.stringify((await h.store.runs.get(first.id))?.run)).not.toContain(PRIVATE_REASON);
      expect(h.prompts).toEqual([INSTRUCTION]);
      await local.server.close();

      const off = await h.start("off");
      const checkpointId = second.lastCheckpointId!;
      const surfaces = [`/threads/${thread.id}/stream?untilIdle=true`, `/runs/${second.id}/trace-tree`,
        `/runs/${second.id}/test-row?nodeId=desk`, `/runs/${second.id}/join`, `/runs/${second.id}/state`,
        `/runs/${second.id}/checkpoints/${checkpointId}`, `/threads/${thread.id}/state?checkpointId=${checkpointId}`];
      for (const path of surfaces) masked(await off.get(path), path);
      const replay = await off.client.send("POST", `/studio/v1/interrupts/${interruptId}/resolve`,
        { decision: "respond", response: INSTRUCTION, reason: PRIVATE_REASON }, { "idempotency-key": "packet-instruction" });
      masked(JSON.stringify(replay), "review decision replay");
      const row = await off.client.addDatasetRow("masked", { step: { runId: second.id, nodeId: "desk" } });
      masked(JSON.stringify(row), "saved dataset row");
      expect(await Promise.all(controlPaths.map((path) => off.get(path)))).toEqual(plainLocal);
      expect(await h.rawEvents(second.id)).toEqual(bytes);

      const copy = await off.client.copyThread(thread.id);
      const copied = copy.runs.at(-1)!;
      expect(copied.id).not.toBe(second.id);
      // The copied thread does not depend on the original's private interrupt row.
      await off.client.deleteThread(thread.id, { deleteRuns: true });
      masked(await off.get(`/runs/${copied.id}?include=request`), "copied request and run");
      masked(await off.get(`/threads/${copy.id}/stream?untilIdle=true`), "copied event replay");
    }, 45_000);

    it("masks new durable events and local traces while retaining raw prompt history", async () => {
      const h = await fixture(external), local = await h.start("local");
      const thread = await local.client.createThread({ entryId: "desk" });
      await reviewedTurn(local.client, thread.id);
      await local.server.close();

      const off = await h.start("off");
      const frames: Array<{ event?: string; data: string }> = [];
      const stream = off.client.openStream(`/studio/v1/threads/${thread.id}/stream`, { onFrame: (frame) => { frames.push(frame); } }, true);
      cleanups.push(() => stream.close());
      await expect.poll(() => frames.some(({ event }) => event === "studio.replayed"), { timeout: 10_000 }).toBe(true);
      const response = await off.client.sendChatMessage(thread.id, { message: FOLLOW_UP });
      masked(JSON.stringify(response), "new run response");
      expect(h.prompts).toEqual([INSTRUCTION]);
      masked((await h.rawEvents(response.id)).join("\n"), "new durable event rows");
      await expect.poll(() => frames.some(({ event, data }) => event === "studio.end" && JSON.parse(data).runId === response.id), { timeout: 10_000 }).toBe(true);
      masked(frames.filter(({ data }) => JSON.parse(data).runId === response.id).map(({ data }) => data).join("\n"), "thread live stream");
      stream.close();
      await off.server.close();
      masked(JSON.stringify(await h.trace.read(response.id)), "new durable local trace");
      const raw = await h.store.runs.get(response.id);
      expect(raw?.run.output).toBe(`Retrieved: ${INSTRUCTION} (${PRIVATE_REASON})`);
    }, 45_000);
  });
}
