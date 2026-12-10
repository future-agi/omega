// A thread run request whose command carries goto can move control to any declared node, so it needs the state-write decision
// (updateThreadState) as well as resumeRun. Through the real front, a policy module, Studio and a SQLite store: a caller allowed
// to resume but not to write state is refused with the answer a denied update gets, byte for byte, and nothing runs; a resume
// alone stays a resumeRun decision. Deterministic native workflow, loopback only.
//
// The graph: input -> pre, input -> d, pre -> ask (waits) -> b, c; b, c, d -> post (a join).
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { serveActionOf } from "./auth/actions.js";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-goto-auth-deploy-token-000000000000000000000000";
const at = "2026-01-01T00:00:00.000Z";

/** Every decision is recorded; the operations in `denied` are refused (a 404 with a reason that must not reach the caller). */
async function fixture(denied: readonly string[]) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-command-goto-auth-"));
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

const RUN_PATHS = ["/studio/v1/threads/thread-j/runs", "/studio/v1/threads/thread-j/runs/stream"];

const GOTO_COMMANDS: Array<[string, Record<string, unknown>]> = [
  ["goto alone", { goto: "b" }],
  ["resume and goto", { resume: "yes", goto: "b" }],
  ["resume, update and goto", { resume: "yes", update: { plan: "B" }, goto: "b" }],
  ["update and goto", { update: { plan: "B" }, goto: "b" }],
  ["a list of targets", { goto: ["b", "c"] }],
  ["a Send target", { resume: "yes", goto: { node: "b", input: {} } }]
];

it.each(RUN_PATHS.flatMap((pathname) => GOTO_COMMANDS.map(([name, command]) => [pathname, name, command] as const)))(
  "refuses %s on %s without updateThreadState, with the answer a denied update gets, and forwards nothing",
  async (pathname, _name, command) => {
    const f = await fixture(["updateThreadState"]);
    await f.startWaiting();
    const forward = vi.spyOn(proxy, "forwardRequest");
    forward.mockClear();
    const deniedUpdate = await f.raw(await f.post(pathname, { command: { resume: "yes", update: { plan: "B" } } }));
    expect(deniedUpdate.status).toBe(403);
    const refused = await f.raw(await f.post(pathname, { command }));
    expect(refused).toEqual(deniedUpdate);
    expect(refused.body).not.toContain("policy-secret-reason");
    expect(forward).not.toHaveBeenCalled();
  }, 90_000);

it("starts no run and leaves the thread waiting when a goto is refused", async () => {
  const f = await fixture([]);
  const waiting = await f.startWaiting();
  const before = await f.runsLength();
  f.denied.add("updateThreadState");
  for (const pathname of RUN_PATHS) for (const [, command] of GOTO_COMMANDS) await f.post(pathname, { command });
  expect(await f.runsLength()).toBe(before);
  expect(((await (await f.get(`/studio/v1/runs/${encodeURIComponent(waiting.id)}`)).json()) as { status: string }).status).toBe("waiting");
  // The decision is asked as updateThreadState on the thread, after resumeRun on the waiting run.
  expect(f.seen.map((request) => request.operationId)).toContain("resumeRun");
  expect(f.seen.findLast((request) => request.operationId === "updateThreadState")).toMatchObject({
    ...serveActionOf("updateThreadState"), pathname: "/studio/v1/threads/thread-j/state", resourceContext: { kind: "thread", state: "found", threadId: "thread-j" }
  });
}, 120_000);

it("answers a command with goto and no resumeRun grant with the resumeRun refusal, whatever updateThreadState says", async () => {
  const f = await fixture([]);
  await f.startWaiting();
  f.denied.add("resumeRun");
  const forward = vi.spyOn(proxy, "forwardRequest");
  const resumeOnly = await f.raw(await f.post(RUN_PATHS[0]!, { command: { resume: "yes" } }));
  expect(resumeOnly.status).toBe(404);
  expect(await f.raw(await f.post(RUN_PATHS[0]!, { command: { goto: "b" } }))).toEqual(resumeOnly);
  f.denied.add("updateThreadState");
  expect(await f.raw(await f.post(RUN_PATHS[0]!, { command: { goto: "b" } }))).toEqual(resumeOnly);
  expect(forward).not.toHaveBeenCalled();
}, 90_000);

it("a resume alone stays a resumeRun decision: it is allowed without updateThreadState and asks only resumeRun", async () => {
  const f = await fixture([]);
  const waiting = await f.startWaiting();
  f.denied.add("updateThreadState");
  const seenBefore = f.seen.length;
  const resumed = await f.post(RUN_PATHS[0]!, { command: { resume: "yes" } });
  expect(resumed.status).toBe(200);
  expect(f.seen.slice(seenBefore).map((request) => request.operationId)).not.toContain("updateThreadState");
  const done = await (await f.get(`/studio/v1/runs/${encodeURIComponent(waiting.id)}`)).json() as { status: string };
  expect(done.status).toBe("succeeded");
}, 90_000);

it("allows goto, resume with goto and a goto alone when both are granted, and a goto behind an approval leaves it pending", async () => {
  const f = await fixture([]);
  await f.startWaiting();
  /** The thread's newest run and how many approvals wait on the thread. */
  const state = async () => {
    const list = await (await f.get("/studio/v1/threads/thread-j/runs")).json() as { runs: Array<{ id: string; status: string }> };
    const interrupts = await (await f.get("/studio/v1/interrupts?threadId=thread-j")).json() as { interrupts: Array<{ status?: string }> };
    return { newest: list.runs[0]!.status, pending: interrupts.interrupts.filter((row) => row.status === "pending").length };
  };
  expect(await state()).toEqual({ newest: "waiting", pending: 1 });
  // resume + goto "pre": the run comes back to the approval and waits again.
  const gone = await f.post(RUN_PATHS[0]!, { command: { resume: "first", goto: "pre" } });
  expect(gone.status).toBe(200);
  expect(((await gone.json()) as { status: string }).status).toBe("waiting");
  expect(await state()).toEqual({ newest: "waiting", pending: 1 });
  // A goto alone also needs both grants and leaves the approval pending until it is answered.
  const alone = await f.post(RUN_PATHS[0]!, { command: { goto: "d" } });
  expect(alone.status).not.toBe(403);
  expect(await state()).toEqual({ newest: "waiting", pending: 1 });
  const answered = await f.post(RUN_PATHS[0]!, { command: { resume: "second" } });
  expect(answered.status).toBe(200);
  expect(((await answered.json()) as { status: string }).status).toBe("succeeded");
  expect((await state()).pending).toBe(0);
}, 120_000);

it("allows resume with update and goto when both are granted", async () => {
  const f = await fixture([]);
  await f.startWaiting();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const sent = await f.post(RUN_PATHS[0]!, { command: { resume: "yes", update: {}, goto: "pre" } });
  expect(sent.status).not.toBe(403);
  expect(forward).toHaveBeenCalledTimes(1);
  expect(f.seen.map((request) => request.operationId)).toEqual(expect.arrayContaining(["resumeRun", "updateThreadState"]));
}, 90_000);

it("(control) a command without goto asks the same decisions as before", async () => {
  const f = await fixture([]);
  await f.startWaiting();
  f.seen.length = 0;
  await f.post(RUN_PATHS[0]!, { command: { resume: "yes" } });
  expect(f.seen.map((request) => request.operationId)).not.toContain("updateThreadState");
}, 90_000);
