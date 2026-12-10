// The interrupt routes on a Postgres run store URL: a pause raised through one server is listed, read, streamed and decided
// through another, and decided exactly once. Each server has its own SQLite file and its own pool on one schema; the store
// is the real one openStudioRunStoreUrl opens. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is never
// printed.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { withStudioToken, type StudioInterrupt, type StudioInterruptList } from "@omega/studio-protocol";
import {
  app as supportApp, OUTBOX_ENV, workflow as supportTools, WRITES_LOG
} from "../../fixtures/studio-fixture/entries/support-tools.js";
import type { StudioProject } from "../project/types.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
/** One deployment's synthetic mask key: these servers share one mask set, as every server of a deployment does. */
const TEST_MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };
const SCHEMA = "omega_interrupts_url";
const TOKEN = "studio_unit_test_token_00000000000000000000";
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const fetchWithToken: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

/** A pair of waits: each is answered by a resume with its own key. */
const waits: AgentWorkflow = {
  id: "batch", name: "Batch decisions", entryNodeIds: ["left", "right"], nodes: [
    { id: "left", kind: "wait", config: { resumeKey: "left-answer", answerSchema: { type: "string" } } },
    { id: "right", kind: "wait", config: { resumeKey: "right-answer", answerSchema: { type: "string" } } }
  ], edges: []
};

/** One server: its own SQLite file and its own connections to the schema; the run path is in Postgres. */
async function server(dir: string, kind: "tools" | "waits", masks = TEST_MASKS): Promise<StudioServerHandle> {
  const external = await openStudioRunStoreUrl(url!, { schema: SCHEMA, masks });
  const devStore = await StudioDevStore.open({
    location: path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`), runs: external.runs,
    runStore: {
      index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
      writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, interrupts: external.store.interrupts, deletion: external.store.deletion,
      close: () => external.close()
    }
  });
  const project: StudioProject | undefined = kind === "tools" ? {
    name: "interrupts-url", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{
      id: "support-tools", kind: "workflow", label: "Support tools", source: { module: "./entries/support-tools.ts", export: "workflow" },
      body: { workflow: supportTools.workflow, agents: [], tools: [], fixture: { workflow: supportTools.workflow, app: supportApp(studioRuntimeHooks()), definition: supportTools } }
    }]
  } : undefined;
  const handle = await startStudioServer({ sharedMasks: external.masks!, token: TOKEN, devStore, ...(project === undefined ? { fixture: { workflow: waits } } : { project }) });
  cleanups.push(async () => { await handle.close(); devStore.close(); await external.close(); });
  return handle;
}

async function call<T = any>(target: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetchWithToken(target.url + route, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
  });
  return { status: response.status, body: await response.json() as T };
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 15_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const writes = (outbox: string) => existsSync(path.join(outbox, WRITES_LOG)) ? readFileSync(path.join(outbox, WRITES_LOG), "utf8").split("\n").filter(Boolean) : [];

/** The frames of an event stream until `stop` says so (bounded): [id, kind, data] triples. */
async function frames(target: StudioServerHandle, route: string, stop: (kinds: string[]) => boolean, timeoutMs = 20_000): Promise<Array<{ id: string | undefined; kind: string; data: any }>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const response = await fetchWithToken(target.url + route, { signal: controller.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const seen: Array<{ id: string | undefined; kind: string; data: any }> = [];
  let buffer = "";
  try {
    while (!stop(seen.map((frame) => frame.kind))) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const data = block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
        const kind = block.split("\n").find((line) => line.startsWith("event: "))?.slice(7);
        if (data !== "" && kind !== undefined) seen.push({ id: block.split("\n").find((line) => line.startsWith("id: "))?.slice(4), kind, data: JSON.parse(data) });
      }
    }
  } finally { clearTimeout(timer); controller.abort(); await reader.cancel().catch(() => undefined); }
  return seen;
}

describe.skipIf(url === undefined || url === "")("interrupts on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  let dir: string;
  let outbox: string;
  beforeEach(async () => {
    await dropPostgresStudioRunStoreSchema(url!, SCHEMA);
    dir = mkdtempSync(path.join(tmpdir(), "omega-interrupts-url-"));
    outbox = path.join(dir, "outbox");
    const previous = process.env[OUTBOX_ENV];
    process.env[OUTBOX_ENV] = outbox;
    cleanups.push(async () => {
      await dropPostgresStudioRunStoreSchema(url!, SCHEMA);
      rmSync(dir, { recursive: true, force: true });
      if (previous === undefined) delete process.env[OUTBOX_ENV]; else process.env[OUTBOX_ENV] = previous;
    });
  });

  /** A run on `a` whose write_file call waits for a decision; `b` lists it. */
  async function toolApproval() {
    const a = await server(dir, "tools"), b = await server(dir, "tools");
    const started = await call(a, "POST", "/studio/v1/runs", { entry: "support-tools", input: NOTE }, { prefer: "respond-async" });
    expect(started.status).toBe(202);
    const runId = started.body.id as string;
    const listed = await poll(() => call(b, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`),
      (answer) => answer.body.interrupts.length > 0, "the write_file approval on the second server");
    return { a, b, runId, interrupt: listed.body.interrupts[0] as StudioInterrupt };
  }
  const decide = (target: StudioServerHandle, id: string, body: unknown) =>
    call(target, "POST", `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, body);

  it("a tool approval raised on a URL is listed and resolved on another server, exactly once", async () => {
    const { a, b, runId, interrupt } = await toolApproval();
    expect(interrupt).toMatchObject({ kind: "tool", status: "pending", runId });
    // Read on the server that did not raise it, and on the one that did.
    expect((await call(b, "GET", `/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}`)).body).toMatchObject({ id: interrupt.id, status: "pending" });
    expect((await call(a, "GET", "/studio/v1/interrupts")).body.interrupts.map((row: StudioInterrupt) => row.id)).toContain(interrupt.id);
    expect((await call(b, "GET", "/studio/v1/interrupts")).body).toMatchObject({ pending: 1 });
    expect(writes(outbox)).toHaveLength(0);

    // Both servers decide at once: exactly one decision is taken, the other is told who won.
    const [first, second] = await Promise.all([decide(a, interrupt.id, { decision: "approve" }), decide(b, interrupt.id, { decision: "approve" })]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const loser = first.status === 409 ? first : second, winner = first.status === 200 ? first : second;
    expect(loser.body).toMatchObject({ error: { code: expect.stringMatching(/^(interrupt_already_resolved|idempotency_in_flight)$/) } });
    expect(winner.body.interrupt).toMatchObject({ id: interrupt.id, status: "resolved" });

    // The run goes on in the attempt that holds the call, and the call runs once.
    await poll(() => call(b, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`), (answer) => answer.body.status === "succeeded", "the run to finish");
    expect(writes(outbox)).toHaveLength(1);
    for (const target of [a, b]) {
      const read = await call(target, "GET", `/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}`);
      expect(read.body).toMatchObject({ status: "resolved", resolution: { decision: "approve" } });
      // Decided already: a later decision is refused with the receipt of the first, never taken twice.
      const again = await decide(target, interrupt.id, { decision: "reject", reason: "late" });
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ error: { code: "interrupt_already_resolved" } });
    }
    expect(writes(outbox)).toHaveLength(1);
  }, 120_000);

  it("a rejected tool approval on another server refuses the call; nothing is written", async () => {
    const { a, b, runId, interrupt } = await toolApproval();
    const rejected = await decide(b, interrupt.id, { decision: "reject", reason: "not today" });
    expect(rejected.status).toBe(200);
    expect(rejected.body.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "reject", reason: "not today" } });
    await poll(() => call(a, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`), (answer) => answer.body.status !== "running", "the run to stop");
    expect(writes(outbox)).toHaveLength(0);
  }, 120_000);

  it("the interrupt stream on a URL carries what another server raised and what was decided on it", async () => {
    const a = await server(dir, "tools"), b = await server(dir, "tools");
    const watching = frames(b, "/studio/v1/interrupts/stream", (kinds) => kinds.includes("interrupt.resolved"));
    const started = await call(a, "POST", "/studio/v1/runs", { entry: "support-tools", input: NOTE }, { prefer: "respond-async" });
    const runId = started.body.id as string;
    const listed = await poll(() => call(a, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`), (answer) => answer.body.interrupts.length > 0, "the approval");
    const id = listed.body.interrupts[0].id as string;
    expect((await decide(a, id, { decision: "approve" })).status).toBe(200);
    const seen = await watching;
    const kinds = seen.map((frame) => frame.kind);
    expect(kinds).toContain("interrupt.created");
    expect(kinds).toContain("interrupt.resolved");
    expect(kinds.indexOf("interrupt.created")).toBeLessThan(kinds.indexOf("interrupt.resolved"));
    // Every event keeps its place by an id, so a reconnect with Last-Event-ID replays only what came after.
    const ids = seen.filter((frame) => frame.id !== undefined).map((frame) => Number(frame.id));
    expect([...ids].sort((x, y) => x - y)).toEqual(ids);
    const created = seen.find((frame) => frame.kind === "interrupt.created")!;
    const replay = await frames(a, "/studio/v1/interrupts/stream", (found) => found.includes("studio.replayed"));
    expect(replay.map((frame) => frame.kind)).toContain("interrupt.resolved");
    const after = await fetchWithToken(`${a.url}/studio/v1/interrupts/stream`, { headers: { "last-event-id": created.id! }, signal: AbortSignal.timeout(10_000) });
    const text = (await after.body!.getReader().read()).value;
    expect(new TextDecoder().decode(text)).not.toContain("interrupt.created");
  }, 120_000);

  it("a wait raised on a URL is answered on another server, exactly once, and the run goes on", async () => {
    const a = await server(dir, "waits"), b = await server(dir, "waits");
    const run = await call(a, "POST", "/studio/v1/runs", { input: "question" });
    expect(run.body.status).toBe("waiting");
    const listed = await poll(() => call(b, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(run.body.id)}`), (answer) => answer.body.interrupts.length === 2, "both waits");
    const left = (listed.body.interrupts as StudioInterrupt[]).find((row) => row.nodeId === "left")!;
    const [first, second] = await Promise.all([
      decide(a, left.id, { decision: "answer", answer: "from a" }), decide(b, left.id, { decision: "answer", answer: "from b" })
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const read = await call(a, "GET", `/studio/v1/interrupts/${encodeURIComponent(left.id)}`);
    expect(read.body).toMatchObject({ status: "resolved", resolution: { decision: "answer" } });
    expect(["from a", "from b"]).toContain(read.body.resolution.answer);
  }, 120_000);

  it("checks mask scope only for interrupts selected by run, thread, and status filters", async () => {
    const own = await server(dir, "waits");
    const other = await server(dir, "waits", { key: Buffer.alloc(32, 0x88), deployment: "other-test-deployment" });
    async function waiting(target: StudioServerHandle) {
      const thread = await call<{ id: string }>(target, "POST", "/studio/v1/threads", { entryId: waits.id });
      expect(thread.status).toBe(201);
      const run = await call<{ id: string; status: string }>(target, "POST", `/studio/v1/threads/${thread.body.id}/runs`, { input: "question" });
      expect(run.body.status).toBe("waiting");
      return { runId: run.body.id, threadId: thread.body.id };
    }
    const list = (query: string) => call<StudioInterruptList>(own, "GET", `/studio/v1/interrupts?${query}`);
    const ours = await waiting(own);
    const ready = await list(`runId=${encodeURIComponent(ours.runId)}`);
    expect(ready.body.interrupts).toHaveLength(2);
    const theirs = await waiting(other);
    function checkRows(answer: Awaited<ReturnType<typeof list>>, status: StudioInterrupt["status"], pending: number) {
      expect.soft(answer.status).toBe(200);
      if (answer.status !== 200) return;
      expect(answer.body.pending).toBe(pending);
      expect(answer.body.interrupts).toHaveLength(2);
      for (const row of answer.body.interrupts) expect(row).toMatchObject({ ...ours, status });
    }
    checkRows(await list(`runId=${encodeURIComponent(ours.runId)}&status=all`), "pending", 4);
    checkRows(await list(`threadId=${encodeURIComponent(ours.threadId)}&status=all`), "pending", 4);

    for (const query of ["status=all", `runId=${encodeURIComponent(theirs.runId)}&status=all`]) {
      const refused = await list(query);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: { code: "storage_unavailable", details: { runId: theirs.runId } } });
    }

    const resolved = await call(own, "POST", "/studio/v1/interrupts/resolve", {
      resolutions: ready.body.interrupts.map((row) => ({ interruptId: row.id, decision: "answer", answer: row.nodeId }))
    });
    expect(resolved.status).toBe(200);
    checkRows(await list("status=resolved"), "resolved", 2);
  }, 120_000);

  it("a batch of waits on a URL is decided on another server in one resume", async () => {
    const a = await server(dir, "waits"), b = await server(dir, "waits");
    const run = await call(a, "POST", "/studio/v1/runs", { input: "question" });
    expect(run.body.status).toBe("waiting");
    const listed = await poll(() => call(b, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(run.body.id)}`), (answer) => answer.body.interrupts.length === 2, "both waits");
    const rows = listed.body.interrupts as StudioInterrupt[];
    const batch = { resolutions: rows.map((row) => ({ interruptId: row.id, decision: "answer", answer: `${row.nodeId} value` })) };
    const resolved = await call(b, "POST", "/studio/v1/interrupts/resolve", batch);
    expect(resolved.status).toBe(200);
    expect(resolved.body.receipts.map((receipt: { interruptId: string }) => receipt.interruptId)).toEqual(rows.map((row) => row.id));
    const finished = await poll(() => call(a, "GET", `/studio/v1/runs/${encodeURIComponent(run.body.id)}`), (answer) => answer.body.status === "succeeded", "the run to finish");
    expect(finished.body.status).toBe("succeeded");
    // The same batch again is refused: its interrupts are decided.
    const again = await call(a, "POST", "/studio/v1/interrupts/resolve", batch);
    expect(again.status).toBe(409);
  }, 120_000);
});
