// A thread run request that carries LangGraph's command resumes the thread's waiting run instead of starting one. Through the
// real front, a policy, Studio and a SQLite store, it is authorized as what it does: resumeRun (runs:update) on each run it
// could resume, and, when it carries an update, updateThreadState (runs:create) on the thread, as a resolve with an update is.
// A caller allowed to start runs on the thread but not to resume or write state is refused and nothing is forwarded.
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
const TOKEN = "synthetic-run-command-deploy-token-0000000000000000000000";
const at = "2026-01-01T00:00:00.000Z";

/** `denied` is the one resource:action the policy refuses (404, with a reason that must not reach the caller). */
async function fixture(denied: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-command-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: {
        ${JSON.stringify(denied)}: request => { seen.push(request); return { allow: false, status: 404, reason: 'policy-secret-reason' }; },
        '*': request => { seen.push(request); return { allow: true }; }
      }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-a", entryId: "greet", name: "alice", metadata: {}, createdAt: at, updatedAt: at });
  seed.threads.link({ runId: "run-a", threadId: "thread-a", entryId: "greet", createdAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>> };
  const post = (pathname: string, body: unknown) => fetch(`${server.url}${pathname}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  return { seen, post };
}

it("asks resumeRun's permission on the thread's waiting run for a command, and refuses without forwarding", async () => {
  const f = await fixture("runs:update");
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const pathname of ["/studio/v1/threads/thread-a/runs", "/studio/v1/threads/thread-a/runs/stream"]) {
    const refused = await f.post(pathname, { command: { resume: "yes" } });
    expect(refused.status, pathname).toBe(404);
    expect(f.seen.at(-1)).toMatchObject({ operationId: "resumeRun", ...serveActionOf("resumeRun"), pathname: "/studio/v1/runs/run-a/resume" });
  }
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("asks updateThreadState's permission too when the command carries an update, with one fixed 403", async () => {
  const f = await fixture("runs:create");
  const forward = vi.spyOn(proxy, "forwardRequest");
  const refused = await f.post("/studio/v1/threads/thread-a/runs", { command: { resume: "yes", update: { plan: "B" } } });
  expect(refused.status).toBe(403);
  expect(await refused.text()).not.toContain("policy-secret-reason");
  expect(f.seen.at(-1)).toMatchObject({ operationId: "updateThreadState", ...serveActionOf("updateThreadState"),
    pathname: "/studio/v1/threads/thread-a/state", resourceContext: { kind: "thread", state: "found", threadId: "thread-a" } });
  expect(forward).not.toHaveBeenCalled();
  // The same command without an update is forwarded: Studio answers it (here, nothing waits on the thread).
  const plain = await f.post("/studio/v1/threads/thread-a/runs", { command: { resume: "yes" } });
  expect(plain.status).not.toBe(403);
  expect(forward).toHaveBeenCalledTimes(1);
}, 60_000);

it("forwards the runs it authorized with the command, so Studio takes the command on one of them only", async () => {
  const f = await fixture("runs:delete");
  const forward = vi.spyOn(proxy, "forwardRequest");
  const sent = await f.post("/studio/v1/threads/thread-a/runs", { command: { resume: "yes" } });
  expect(sent.status).not.toBe(403);
  expect(forward).toHaveBeenCalledTimes(1);
  expect(forward.mock.calls[0]![2]).toMatchObject({ commandRuns: ["run-a"] });
}, 60_000);

it("(control) an ordinary thread run asks only threads:create_run, as before", async () => {
  const f = await fixture("runs:update");
  const forward = vi.spyOn(proxy, "forwardRequest");
  const started = await f.post("/studio/v1/threads/thread-a/runs", { input: { name: "Ada" } });
  expect(started.status).not.toBe(404);
  expect(f.seen.map((request) => request.operationId)).not.toContain("resumeRun");
  expect(forward).toHaveBeenCalledTimes(1);
}, 60_000);

it("asks resumeRun's permission on a waiting run whose interrupt row is written only when the command looks, and refuses without forwarding", async () => {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-command-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries", "ask.ts"), `
    import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge } from "@omega/core";
    export const workflow = defineWorkflow({
      id: "ask", name: "Ask",
      steps: [inputStep("input"), waitStep("ask", { resumeKey: "ask" }), outputStep("final")],
      edges: [workflowEdge("input", "ask"), workflowEdge("ask", "final")]
    });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "ask", kind: "workflow", module: "./entries/ask.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // Only the thread's newest run (a link with no run behind it) may be resumed by this caller.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: {
        'runs:update': request => { seen.push(request); return request.pathname === '/studio/v1/runs/run-z/resume' ? { allow: true } : { allow: false, status: 404, reason: 'policy-secret-reason' }; },
        '*': request => { seen.push(request); return { allow: true }; }
      }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-w", entryId: "ask", name: "alice", metadata: {}, createdAt: at, updatedAt: at });
  seed.close();
  const options = { projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } };
  // A first server: the run waits at its interrupt.
  const first = await startAgentServer(options);
  let firstOpen = true;
  cleanups.push(() => firstOpen ? first.close() : undefined);
  const started = await fetch(`${first.url}/studio/v1/threads/thread-w/runs`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: { question: "go?" } })
  });
  const waiting = await started.json() as { id: string; status: string };
  expect(waiting.status).toBe("waiting");
  firstOpen = false;
  await first.close();
  // Between servers: no interrupt row is stored for it, and a newer run is linked to the thread.
  const between = await StudioDevStore.open({ location: storePath });
  between.sqlite.prepare("DELETE FROM studio_interrupts WHERE run_id = ?").run(waiting.id);
  between.threads.link({ runId: "run-z", threadId: "thread-w", entryId: "ask", createdAt: at });
  between.close();
  const server = await startAgentServer(options);
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>> };
  const forward = vi.spyOn(proxy, "forwardRequest");
  const refused = await fetch(`${server.url}/studio/v1/threads/thread-w/runs`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command: { resume: "yes" } })
  });
  expect(refused.status).toBe(404);
  expect(seen.filter((request) => request.operationId === "resumeRun").map((request) => request.pathname))
    .toContain(`/studio/v1/runs/${encodeURIComponent(waiting.id)}/resume`);
  expect(forward).not.toHaveBeenCalled();
  const after = await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(waiting.id)}`);
  expect(((await after.json()) as { status: string }).status).toBe("waiting");
}, 90_000);
