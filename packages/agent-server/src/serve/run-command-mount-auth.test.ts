// A run command on every route that takes a command body, and on the LangGraph-compatible routes that could carry one. Through the
// real front, a policy module that grants resumeRun and denies updateThreadState (or grants both), Studio and a SQLite store.
//
//   The LangGraph-wire mount (POST /threads/{id}/runs, /runs/wait, /runs/stream) carries LangGraph's own Command shapes (goto as a
//   string, a list or Send objects; update as an object or a list of pairs; resume) to the thread's waiting run, and decides an update
//   or a goto on updateThreadState before anything is forwarded: without it nothing is resumed, written or streamed.
//   A command the front cannot read as resume, update or goto (not an object, a key it does not know) on a route that takes a
//   command is refused as a denied update is, byte for byte, before it is forwarded.
//   A stored cron request that holds a command is not fired as one.
//
// The graph: input -> pre, input -> d, pre -> ask (waits) -> b, c; b, c, d -> post (a join). Deterministic native workflow, loopback only.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveCronFire } from "./crons.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-mount-auth-deploy-token-0000000000000000000000";
const at = "2026-01-01T00:00:00.000Z";

/** Every decision is recorded; the operations in `denied` are refused (a 404 with a reason that must not reach the caller). */
async function fixture(denied: readonly string[]) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-command-mount-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries", "join.ts"), `
    import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge } from "@omega/core";
    export const workflow = defineWorkflow({
      id: "join", name: "Join",
      steps: [inputStep("input"), decisionStep("pre"), decisionStep("d"), waitStep("ask", { resumeKey: "ask", config: { answerSchema: { type: "string" } } }),
        decisionStep("b"), decisionStep("c"), outputStep("post")],
      edges: [workflowEdge("input", "pre"), workflowEdge("input", "d"), workflowEdge("pre", "ask"), workflowEdge("ask", "b"), workflowEdge("ask", "c"),
        workflowEdge("b", "post"), workflowEdge("c", "post"), workflowEdge("d", "post")]
    });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "join", kind: "workflow", module: "./entries/join.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const denied = new Set(${JSON.stringify([...denied])});
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: { '*': request => { seen.push(request); return denied.has(request.operationId) ? { allow: false, status: 404, reason: 'policy-secret-reason' } : { allow: true }; } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-j", entryId: "join", name: "alice", metadata: {}, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen, denied: deniedSet } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>>; denied: Set<string> };
  const post = (pathname: string, body: unknown) => fetch(`${server.url}${pathname}`, {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": TOKEN }, body: JSON.stringify(body)
  });
  const get = (pathname: string) => fetch(`${server.url}${pathname}`, { headers: { "x-api-key": TOKEN } });
  /** What a caller sees of an answer: status line, every header but the clock and the request ids, and the body bytes. */
  const raw = async (response: Response) => ({
    status: response.status, statusText: response.statusText,
    headers: [...response.headers].filter(([name]) => name !== "date" && !/request-id|receipt/.test(name)).sort(),
    body: await response.text()
  });
  const runs = async () => ((await (await get("/studio/v1/threads/thread-j/runs")).json()) as { items?: unknown[] } | unknown[]);
  const runsLength = async () => { const list = await runs(); return Array.isArray(list) ? list.length : (list.items?.length ?? -1); };
  const startWaiting = async () => {
    const started = await post("/studio/v1/threads/thread-j/runs", { input: { question: "go?" } });
    const run = await started.json() as { id: string; status: string };
    expect(run.status).toBe("waiting");
    return run;
  };
  return { seen, denied: deniedSet, post, get, raw, runsLength, startWaiting };
}

/** The waiting run and the thread's state: a refused command changes neither. */
async function snapshot(f: Awaited<ReturnType<typeof fixture>>, runId: string) {
  const run = await (await f.get(`/studio/v1/runs/${encodeURIComponent(runId)}`)).json() as { status: string; checkpoints?: Array<{ id: string }> };
  const state = await f.get("/studio/v1/threads/thread-j/state");
  return { status: run.status, checkpoints: run.checkpoints?.length, state: await state.text(), runs: await f.runsLength() };
}

const THREAD_PATH = "/studio/v1/threads/thread-j/runs";
// The five shapes, then LangGraph's own Command shapes: goto as a string, a list and Send objects, update as an object and as pairs.
const SHAPES: Array<[string, Record<string, unknown>]> = [
  ["update alone", { update: { plan: "B" } }],
  ["goto alone", { goto: "b" }],
  ["update and goto", { update: { plan: "B" }, goto: "b" }],
  ["resume and update", { resume: "yes", update: { plan: "B" } }],
  ["resume alone", { resume: "yes" }],
  ["goto as a list", { goto: ["b", "c"] }],
  ["goto as Send objects", { goto: [{ node: "b", input: { plan: "B" } }, { node: "c", input: {} }] }],
  ["update as a list of pairs", { update: [["plan", "B"], ["plan", "C"]] }],
  ["resume with goto as a Send", { resume: "yes", goto: { node: "b", input: { plan: "B" } } }]
];
const MOUNT_ROUTES = ["/threads/thread-j/runs", "/threads/thread-j/runs/wait", "/threads/thread-j/runs/stream"] as const;

// The mount carries a command itself (it resumes the thread's waiting run) and decides it before the resume: updateThreadState on the
// thread for an `update` or a `goto`, so a caller without it is refused the same way for either, and nothing is resumed or written.
const MOUNT_CARRIED: Array<[string, Record<string, unknown>]> = SHAPES.filter(([name]) => ["update alone", "goto alone", "update and goto", "resume and update", "goto as a list"].includes(name));
// A Send object and update pairs are carried as Studio's {node, input} and pairs, decided as a named goto and an object update are.
const MOUNT_SEND_PAIRS: Array<[string, Record<string, unknown>]> = SHAPES.filter(([name]) => ["goto as Send objects", "update as a list of pairs", "resume with goto as a Send"].includes(name));
// The named goto or object update each of those forms is answered as.
const MOUNT_COUNTERPART: Record<string, Record<string, unknown>> = {
  "goto as Send objects": { goto: ["b", "c"] }, "update as a list of pairs": { update: { plan: "B" } }, "resume with goto as a Send": { resume: "yes", goto: "b" }
};

describe("the LangGraph-wire mount", () => {
  it.each(MOUNT_ROUTES)("%s without updateThreadState: a command with an update or a goto is refused alike, and nothing is resumed, written or streamed", async (route) => {
    const f = await fixture(["updateThreadState"]);
    const waiting = await f.startWaiting();
    const before = await snapshot(f, waiting.id);
    const answers = [];
    for (const [name, command] of MOUNT_CARRIED) {
      const answer = await f.raw(await f.post(route, { assistant_id: "join", command }));
      expect(answer.status, name).toBe(403);
      expect(answer.body, name).not.toContain("event:");
      expect(answer.body, name).not.toContain("policy-secret-reason");
      answers.push(answer);
    }
    // One answer for every shape: the refusal does not depend on whether the command carries an update, a goto or both.
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(await snapshot(f, waiting.id)).toEqual(before);
  }, 90_000);

  it.each(MOUNT_ROUTES)("%s carries a Send or pairs command as its named goto or object update: 403 without updateThreadState, the same answer with it", async (route) => {
    const denied = await fixture(["updateThreadState"]);
    const waiting = await denied.startWaiting();
    const before = await snapshot(denied, waiting.id);
    const refusal = await denied.raw(await denied.post(route, { assistant_id: "join", command: { update: { plan: "B" } } }));
    expect(refusal.status).toBe(403);
    for (const [name, command] of MOUNT_SEND_PAIRS) {
      const answer = await denied.raw(await denied.post(route, { assistant_id: "join", command }));
      expect(answer.status, name).toBe(403);
      expect(answer.body, name).not.toContain("event:");
      expect(answer.body, name).not.toContain("policy-secret-reason");
      expect(answer, name).toEqual(refusal);
    }
    expect(await snapshot(denied, waiting.id)).toEqual(before);
    const granted = await fixture([]);
    await granted.startWaiting();
    for (const [name, command] of MOUNT_SEND_PAIRS) {
      const counterpart = await granted.raw(await granted.post(route, { assistant_id: "join", command: MOUNT_COUNTERPART[name] }));
      expect(counterpart.status, name).not.toBe(422);
      expect(await granted.raw(await granted.post(route, { assistant_id: "join", command })), name).toEqual(counterpart);
    }
  }, 90_000);

  it("a Command body never becomes a Studio run body's command: the mount carries it apart from the body", async () => {
    const { fromLangGraphRunBody } = await import("./mounts/langgraph/translate.js");
    expect(Object.fromEntries(MOUNT_SEND_PAIRS.map(([name, command]) => [name, fromLangGraphRunBody({ assistant_id: "join", command }, false)]))).toEqual({
      "goto as Send objects": { assistantId: "join", body: { input: null }, command: { goto: [{ node: "b", input: { plan: "B" } }, { node: "c", input: {} }] } },
      "update as a list of pairs": { assistantId: "join", body: { input: null }, command: { update: [["plan", "B"], ["plan", "C"]] } },
      "resume with goto as a Send": { assistantId: "join", body: { input: null }, command: { resume: "yes", goto: { node: "b", input: { plan: "B" } } } }
    });
    for (const [name, command] of [...MOUNT_CARRIED, ...MOUNT_SEND_PAIRS]) {
      const out = fromLangGraphRunBody({ assistant_id: "join", command }, false);
      expect(Object.keys(out.body).filter((key) => ["command", "update", "goto", "resume"].includes(key)), name).toEqual([]);
      expect(out.command, name).toBeDefined();
    }
  });
});

// A command the front cannot read as resume, update or goto: the front decides it as it decides a command with an update.
const UNREADABLE: Array<[string, unknown]> = [
  ["a null command", null],
  ["a string command", "goto b"],
  ["a list command", [{ goto: "b" }]],
  ["a number command", 7],
  ["a command with a key the front does not know", { resume: "yes", jump: "b" }],
  ["a command with only an unknown key", { jump: "b" }],
  ["a command with a differently cased key", { Goto: "b" }]
];

describe.each(UNREADABLE)("%s on a route that takes a command", (_name, command) => {
  it.each([["thread run", THREAD_PATH], ["thread run stream", `${THREAD_PATH}/stream`]])("%s: without updateThreadState it is refused as a denied update is, and nothing is forwarded", async (_route, pathname) => {
    const f = await fixture(["updateThreadState"]);
    const waiting = await f.startWaiting();
    const deniedUpdate = await f.raw(await f.post(THREAD_PATH, { command: { resume: "yes", update: { plan: "B" } } }));
    expect(deniedUpdate.status).toBe(403);
    const before = await snapshot(f, waiting.id);
    const forward = vi.spyOn(proxy, "forwardRequest");
    forward.mockClear();
    const answer = await f.raw(await f.post(pathname, { command }));
    expect(answer).toEqual(deniedUpdate);
    expect(answer.body).not.toContain("policy-secret-reason");
    expect(forward).not.toHaveBeenCalled();
    expect(await snapshot(f, waiting.id)).toEqual(before);
  }, 90_000);

  it("a run's own resume: without updateThreadState it is refused as a denied update is, and nothing is forwarded", async () => {
    const f = await fixture(["updateThreadState"]);
    const waiting = await f.startWaiting();
    const run = await (await f.get(`/studio/v1/runs/${encodeURIComponent(waiting.id)}`)).json() as { checkpoints: Array<{ id: string }> };
    const checkpointId = run.checkpoints.at(-1)!.id;
    const resumePath = `/studio/v1/runs/${encodeURIComponent(waiting.id)}/resume`;
    const deniedUpdate = await f.raw(await f.post(resumePath, { checkpointId, command: { resume: "yes", update: { plan: "B" } } }));
    expect(deniedUpdate.status).toBe(403);
    const before = await snapshot(f, waiting.id);
    const forward = vi.spyOn(proxy, "forwardRequest");
    forward.mockClear();
    const answer = await f.raw(await f.post(resumePath, { checkpointId, command }));
    expect(answer).toEqual(deniedUpdate);
    expect(forward).not.toHaveBeenCalled();
    expect(await snapshot(f, waiting.id)).toEqual(before);
  }, 90_000);

  it("with both grants the front lets Studio refuse it (400), and nothing is resumed or written", async () => {
    const f = await fixture([]);
    const waiting = await f.startWaiting();
    const before = await snapshot(f, waiting.id);
    const answer = await f.post(THREAD_PATH, { command });
    expect(answer.status).toBe(400);
    expect(await snapshot(f, waiting.id)).toEqual(before);
  }, 90_000);
});

describe("a stored cron request that holds a command", () => {
  it.each(SHAPES)("is not fired as a run command (%s): no request reaches Studio", async (_name, command) => {
    const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no request may be made"));
    const fire = serveCronFire({ host: "127.0.0.1", port: 1, token: "upstream" });
    const cron = { id: "cron-1", entryId: "join", threadId: "thread-j", createdBy: "user:alice", request: { input: null, command } } as never;
    const result = await fire({ cron, idempotencyKey: "k-1", scheduledAt: at } as never);
    expect(fetched).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain("plan");
  });
});
