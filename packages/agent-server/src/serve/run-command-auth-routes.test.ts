// Every route that accepts a run command body asks the same decisions for it. A command that carries an update or a goto needs
// updateThreadState as well as resumeRun, and a caller allowed to resume but not to write state is refused with the answer a denied
// update gets, byte for byte, with nothing resumed and the thread state unchanged; a resume alone stays a resumeRun decision. The
// routes: a thread run, a thread run stream, a run's own resume (POST /runs/{id}/resume carries the same command in its body), and the
// stateless run starts, which Studio refuses for a command. Through the real front, a policy module, Studio and a SQLite store.
// Deterministic native workflow, loopback only.
//
// The graph: input -> pre, input -> d, pre -> ask (waits) -> b, c; b, c, d -> post (a join).
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveActionOf } from "./auth/actions.js";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-routes-auth-deploy-token-000000000000000000000000";
const at = "2026-01-01T00:00:00.000Z";

/** Every decision is recorded; the operations in `denied` are refused (a 404 with a reason that must not reach the caller). */
async function fixture(denied: readonly string[]) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-command-auth-routes-"));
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
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const get = (pathname: string) => fetch(`${server.url}${pathname}`);
  /** What a caller sees of an answer: status, every header but the clock, and the body bytes. */
  const raw = async (response: Response) => ({
    status: response.status,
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


const THREAD_PATH = "/studio/v1/threads/thread-j/runs";
const COMMANDS: Array<[string, Record<string, unknown>, boolean]> = [
  ["update alone", { update: { plan: "B" } }, true],
  ["goto alone", { goto: "b" }, true],
  ["update and goto", { update: { plan: "B" }, goto: "b" }, true],
  ["resume and update", { resume: "yes", update: { plan: "B" } }, true],
  ["resume alone", { resume: "yes" }, false]
];

/** The waiting run and the thread's state: a refused command changes neither. */
async function snapshot(f: Awaited<ReturnType<typeof fixture>>, runId: string) {
  const run = await (await f.get(`/studio/v1/runs/${encodeURIComponent(runId)}`)).json() as { status: string; checkpoints?: Array<{ id: string }> };
  const state = await f.get("/studio/v1/threads/thread-j/state");
  return { status: run.status, checkpoints: run.checkpoints?.length, state: await state.text(), runs: await f.runsLength() };
}

describe.each(COMMANDS)("a run's own resume with %s", (_name, command, needsState) => {
  it("is refused without updateThreadState exactly as a thread run is, and changes nothing; allowed with both grants", async () => {
    const f = await fixture(["updateThreadState"]);
    const waiting = await f.startWaiting();
    const run = await (await f.get(`/studio/v1/runs/${encodeURIComponent(waiting.id)}`)).json() as { checkpoints: Array<{ id: string }> };
    const checkpointId = run.checkpoints.at(-1)!.id;
    const resumePath = `/studio/v1/runs/${encodeURIComponent(waiting.id)}/resume`;
    const deniedOnThread = await f.raw(await f.post(THREAD_PATH, { command: { resume: "yes", update: { plan: "B" } } }));
    expect(deniedOnThread.status).toBe(403);
    const before = await snapshot(f, waiting.id);
    const forward = vi.spyOn(proxy, "forwardRequest");
    forward.mockClear();
    const seenBefore = f.seen.length;
    const answer = await f.raw(await f.post(resumePath, { checkpointId, command }));
    if (needsState) {
      expect(answer).toEqual(deniedOnThread);
      expect(answer.body).not.toContain("policy-secret-reason");
      expect(forward).not.toHaveBeenCalled();
      expect(await snapshot(f, waiting.id)).toEqual(before);
    } else {
      // Studio takes a command on a LangGraph run only; this native run answers 409 for it. The front decided nothing about state.
      expect(answer.status).not.toBe(403);
      expect(f.seen.slice(seenBefore).map((request) => request.operationId)).not.toContain("updateThreadState");
    }
    if (needsState) {
      f.denied.delete("updateThreadState");
      const allowed = await f.post(resumePath, { checkpointId, command });
      expect(allowed.status, await allowed.text()).not.toBe(403);
      expect(f.seen.findLast((request) => request.operationId === "updateThreadState")).toMatchObject({
        ...serveActionOf("updateThreadState"), pathname: "/studio/v1/threads/thread-j/state"
      });
    }
  }, 90_000);
});

it("a run's own resume without a resumeRun grant is refused as before, whatever the command", async () => {
  const f = await fixture(["resumeRun"]);
  const waiting = await f.startWaiting();
  const run = await (await f.get(`/studio/v1/runs/${encodeURIComponent(waiting.id)}`)).json() as { checkpoints: Array<{ id: string }> };
  const resumePath = `/studio/v1/runs/${encodeURIComponent(waiting.id)}/resume`;
  const plain = await f.raw(await f.post(resumePath, { checkpointId: run.checkpoints.at(-1)!.id, command: { resume: "yes" } }));
  expect(plain.status).toBe(404);
  expect(await f.raw(await f.post(resumePath, { checkpointId: run.checkpoints.at(-1)!.id, command: { goto: "b" } }))).toEqual(plain);
}, 90_000);

it.each(["/studio/v1/runs", "/studio/v1/runs/stream"])("%s takes no run command: Studio refuses it and nothing is written", async (pathname) => {
  const f = await fixture(["updateThreadState"]);
  const waiting = await f.startWaiting();
  const before = await snapshot(f, waiting.id);
  for (const [, command] of COMMANDS) {
    const answer = await f.post(pathname, { command });
    expect(answer.status).toBe(400);
  }
  expect(await snapshot(f, waiting.id)).toEqual(before);
}, 90_000);
