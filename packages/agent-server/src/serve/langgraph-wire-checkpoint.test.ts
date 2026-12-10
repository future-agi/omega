// LangGraph-wire S1 r3: a run start that names a checkpoint (`checkpoint_id` / `checkpoint`), as langgraph_sdk and
// @langchain/langgraph-sdk send it (agent-chat-ui's follow-up submits carry the HEAD checkpoint). Real startAgentServer on the serve fixture.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { fromLangGraphRunBody, LangGraphRequestError } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-checkpoint-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const send = async (method: string, route: string, body: unknown, headers: Record<string, string>) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  const call = (method: string, route: string, body?: unknown) => send(method, route, body, { "x-api-key": TOKEN });
  const studio = (method: string, route: string, body?: unknown) => send(method, `/studio/v1${route}`, body, { authorization: `Bearer ${TOKEN}` });
  /** A thread with two finished runs: its checkpoint ids, newest first, and the id of the head (the newest run's last checkpoint). */
  const twoTurns = async (threadId: string) => {
    expect((await call("POST", "/threads", { thread_id: threadId })).status).toBe(200);
    for (const name of ["Ada", "Bo"]) expect((await call("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "greet", input: { name } })).status).toBe(200);
    const history = (await call("POST", `/threads/${threadId}/history`, { limit: 50 })).json as Array<{ checkpoint: { checkpoint_id: string } }>;
    const ids = history.map(item => item.checkpoint.checkpoint_id);
    return { ids, head: ids[0]!, earlier: ids.at(-1)! };
  };
  const lastRun = async (threadId: string) => ((await call("GET", `/threads/${threadId}/runs?limit=1`)).json[0].run_id as string);
  /** The `metadata.threadState` a stored run was started with (undefined when it was not seeded). */
  const seedOf = (runId: string): any => {
    const db = new DatabaseSync(path.join(dir, "runs.sqlite"), { readOnly: true });
    try {
      const row = db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(runId) as { payload_json: string } | undefined;
      expect(row, "stored run").toBeDefined();
      return JSON.parse(row!.payload_json).input?.metadata?.threadState;
    } finally { db.close(); }
  };
  return { call, studio, twoTurns, lastRun, seedOf };
}

describe("run start from a checkpoint (S1 r3)", () => {
  it("treats the head checkpoint as no checkpoint: agent-chat-ui's follow-up runs unseeded", async () => {
    const { call, twoTurns, lastRun, seedOf } = await serve();
    await twoTurns("cp-head");
    const headOf = async () => ((await call("POST", "/threads/cp-head/history", { limit: 1 })).json[0].checkpoint.checkpoint_id as string);
    const body = { assistant_id: "greet", input: { name: "Cy" }, stream_mode: ["values"] };
    const plain = await call("POST", "/threads/cp-head/runs/wait", body);
    const withHead = await call("POST", "/threads/cp-head/runs/wait", { ...body, checkpoint: { thread_id: "cp-head", checkpoint_ns: "", checkpoint_id: await headOf() } });
    expect(plain.status).toBe(200);
    expect(withHead.status).toBe(200);
    expect(JSON.stringify(withHead.json)).toContain("Hello");
    expect(seedOf(await lastRun("cp-head"))).toBeUndefined();
    expect((await call("POST", "/threads/cp-head/runs/stream", { ...body, checkpoint: { checkpoint_id: await headOf() } })).status).toBe(200);
  });

  it("an earlier checkpoint with a new input seeds the new run from that checkpoint's node state", async () => {
    const { call, studio, twoTurns, lastRun, seedOf } = await serve();
    const { earlier, head } = await twoTurns("cp-earlier");
    expect(earlier).not.toBe(head);
    for (const body of [{ checkpoint_id: earlier }, { checkpoint: { checkpoint_id: earlier, checkpoint_ns: "" } }, { checkpoint_id: earlier, checkpoint: { checkpoint_id: earlier } }]) {
      const started = await call("POST", "/threads/cp-earlier/runs/wait", { assistant_id: "greet", input: { name: "Di" }, ...body });
      expect(started.status, JSON.stringify(body)).toBe(200);
      const seed = seedOf(await lastRun("cp-earlier"));
      expect(seed.checkpointId).toBe(earlier);
      const at = (await studio("GET", `/threads/cp-earlier/state?checkpointId=${earlier}`)).json;
      expect(seed.runId).toBe(at.runId);
      expect(seed.values).toEqual((await studio("GET", `/runs/${at.runId}/checkpoints/${earlier}`)).json.checkpoint.state.nodes);
    }
    const history = (await call("POST", "/threads/cp-earlier/history", { limit: 50 })).json as unknown[];
    expect(history.length).toBeGreaterThan(4);
  });

  it("a regenerate from an earlier checkpoint (input null) is a fixed 422", async () => {
    const { call, twoTurns } = await serve();
    const { earlier } = await twoTurns("cp-regen");
    expect(await call("POST", "/threads/cp-regen/runs/wait", { assistant_id: "greet", input: null, checkpoint_id: earlier }))
      .toMatchObject({ status: 422, json: { detail: "Unprocessable Entity" } });
  });

  it("another thread's checkpoint answers exactly like an unknown one: 404, no holder id", async () => {
    const { call, twoTurns } = await serve();
    const mine = await twoTurns("cp-mine");
    const other = await twoTurns("cp-other");
    await call("POST", "/threads", { thread_id: "cp-empty" });
    const foreign = await call("POST", "/threads/cp-mine/runs/wait", { assistant_id: "greet", input: { name: "x" }, checkpoint_id: other.earlier });
    const unknown = await call("POST", "/threads/cp-mine/runs/wait", { assistant_id: "greet", input: { name: "x" }, checkpoint_id: "no-such-checkpoint" });
    expect(foreign).toMatchObject({ status: 404, json: { detail: "Thread cp-mine not found" } });
    expect(foreign.text).toBe(unknown.text);
    expect(foreign.text).not.toContain("run_");
    expect((await call("POST", "/threads/cp-empty/runs/wait", { assistant_id: "greet", input: { name: "x" }, checkpoint_id: mine.head })).status).toBe(404);
  });

  it("refuses a non-empty checkpoint_ns or map, a foreign thread_id, conflicting ids, unknown keys and a bad id with a fixed 422", async () => {
    const { call, twoTurns } = await serve();
    const { earlier, head } = await twoTurns("cp-bad");
    for (const bad of [
      { checkpoint: { checkpoint_id: earlier, checkpoint_ns: "x" } }, { checkpoint: { checkpoint_id: earlier, checkpoint_map: { a: "b" } } },
      { checkpoint: { checkpoint_id: earlier, thread_id: "cp-other" } }, { checkpoint_id: head, checkpoint: { checkpoint_id: earlier } },
      { checkpoint: { checkpoint_id: earlier, surprise: 1 } }, { checkpoint_id: "" }, { checkpoint_id: "x".repeat(201) }, { checkpoint_id: 7 }, { checkpoint: "nope" }
    ]) {
      expect(await call("POST", "/threads/cp-bad/runs/wait", { assistant_id: "greet", input: { name: "x" }, ...bad }), JSON.stringify(bad))
        .toMatchObject({ status: 422, json: { detail: "Invalid LangGraph request" } });
    }
  });

  it("Studio: a stateless run with checkpointId is 400, and fromThreadState false with an earlier checkpoint is 400", async () => {
    const { studio, twoTurns } = await serve();
    const { earlier, head } = await twoTurns("cp-studio");
    expect(await studio("POST", "/runs", { entry: "greet", input: { name: "x" }, checkpointId: earlier }))
      .toMatchObject({ status: 400, json: { error: { code: "invalid_run", details: { field: "checkpointId" } } } });
    expect((await studio("POST", "/threads/cp-studio/runs", { input: { name: "x" }, checkpointId: earlier, fromThreadState: false })).status).toBe(400);
    expect((await studio("POST", "/threads/cp-studio/runs", { input: { name: "x" }, checkpointId: head, fromThreadState: false })).status).toBe(200);
    expect((await studio("POST", "/threads/cp-studio/runs", { input: { name: "x" }, checkpointId: "" })).status).toBe(400);
  });

  it("an enqueued start behind a busy run, and a rolled-back start, keep the seed they captured from the finished checkpoint", async () => {
    const { call, studio, seedOf } = await serve();
    await call("POST", "/threads", { thread_id: "cp-busy" });
    expect((await call("POST", "/threads/cp-busy/runs/wait", { assistant_id: "wait", input: { ms: 0 } })).status).toBe(200);
    const first = (await call("GET", "/threads/cp-busy/runs?limit=1")).json[0].run_id as string;
    const done = (await studio("GET", `/runs/${first}/checkpoints`)).json.items as Array<{ checkpoint: { id: string } }>;
    const finished = done[0]!.checkpoint.id, earlier = done.at(-1)!.checkpoint.id;
    expect(earlier).not.toBe(finished);
    const slow = await call("POST", "/threads/cp-busy/runs", { assistant_id: "wait", input: { ms: 1000 }, multitask_strategy: "enqueue" });
    expect(slow.status).toBe(200);
    const queued = await call("POST", "/threads/cp-busy/runs", { assistant_id: "wait", input: { ms: 0 }, checkpoint_id: earlier, multitask_strategy: "enqueue" });
    expect(queued.status).toBe(200);
    await call("GET", `/threads/cp-busy/runs/${queued.json.run_id}/join`);
    expect(seedOf(queued.json.run_id)).toMatchObject({ runId: first, checkpointId: earlier });
    const rolled = await call("POST", "/threads/cp-busy/runs/wait", { assistant_id: "wait", input: { ms: 0 }, checkpoint_id: earlier, multitask_strategy: "rollback" });
    expect(rolled.status).toBe(200);
    expect(seedOf((await call("GET", "/threads/cp-busy/runs?limit=1")).json[0].run_id)).toMatchObject({ runId: first, checkpointId: earlier });
  });

  it("counts a checkpoint id in code points, as the schema's maxLength does, and treats whitespace as a character like the protocol", () => {
    expect(fromLangGraphRunBody({ assistant_id: "greet", checkpoint_id: "\u{1F600}".repeat(200) }, false, "t").body).toEqual({ input: null, checkpointId: "\u{1F600}".repeat(200) });
    expect(fromLangGraphRunBody({ assistant_id: "greet", checkpoint_id: "  " }, false, "t").body).toEqual({ input: null, checkpointId: "  " });
    expect(() => fromLangGraphRunBody({ assistant_id: "greet", checkpoint_id: "\u{1F600}".repeat(201) }, false, "t")).toThrow(LangGraphRequestError);
  });

  it("maps the checkpoint fields and keeps the other later fields empty-only", () => {
    expect(fromLangGraphRunBody({ assistant_id: "greet", checkpoint: { checkpoint_id: "c1", checkpoint_ns: "", thread_id: "t" } }, false, "t").body).toEqual({ input: null, checkpointId: "c1" });
    expect(fromLangGraphRunBody({ assistant_id: "greet", checkpoint: null, checkpoint_id: null }, false, "t").body).toEqual({ input: null });
    expect(() => fromLangGraphRunBody({ assistant_id: "greet", checkpoint: { checkpoint_id: "c1", thread_id: "t" } }, false)).toThrow(LangGraphRequestError);
    expect(() => fromLangGraphRunBody({ assistant_id: "greet", checkpoint_during: true }, false, "t")).toThrow(LangGraphRequestError);
  });
});
