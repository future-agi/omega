// Real front, persisted thread metadata and Studio's feedback routes: a user scoped to one thread cannot add to, list or
// delete the feedback of a run on another thread. Two handler styles reach it through resourceContext.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "e".repeat(43), at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });

// (a) a raw handler (a `runs` handler answers every runs:* action) that reads resourceContext itself.
const RAW = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { runs: request => {
      const context = request.resourceContext;
      return context && context.kind === 'run' && context.state === 'linked' && context.metadata.owner === request.principal.id
        ? { allow: true } : { allow: false, status: 404, reason: 'Not found' };
    } }
  };
`;
// (b) a filter handler, wrapped the way startLangGraphAuth wraps a LangGraph worker's answer.
const FILTER = `
  import { applyLangGraphFilter } from ${JSON.stringify(new URL("./auth/langgraph-auth.js", import.meta.url).href)};
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { '*': request => applyLangGraphFilter(request, { allow: true, filter: { owner: request.principal.id } }) }
  };
`;

async function fixture(source: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-feedback-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), source);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  const workflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" as const }], edges: [] };
  for (const [thread, owner, run] of [["thread-a", "alice", "run-a"], ["thread-b", "bob", "run-b"]] as const) {
    seed.threads.create({ id: thread, entryId: "greet", name: thread, metadata: { owner }, createdAt: at, updatedAt: at });
    seed.threads.link({ runId: run, threadId: thread, entryId: "greet", createdAt: at });
    seed.index.start({
      id: run, workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: run, createdAt: at, startedAt: at,
      workflow, input: { input: "hi" }, steps: [], checkpoints: []
    }, { pid: process.pid, server: "seed", attempt: `${run}-1` });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (user: string, method: string, run: string, suffix = "") => fetch(`${server.url}/studio/v1/runs/${run}/feedback${suffix}`, {
    method, headers: { "content-type": "application/json", "x-fixture-user": user },
    ...(method === "POST" ? { body: JSON.stringify({ key: "thumbs", value: true }) } : {})
  });
  const items = async (user: string, run: string) => {
    const response = await call(user, "GET", run);
    expect(response.status).toBe(200);
    return ((await response.json()) as { feedback: Array<{ id: string }> }).feedback;
  };
  const add = async (user: string, run: string) => {
    const response = await call(user, "POST", run);
    expect(response.status).toBe(201);
    return ((await response.json()) as { feedback: { id: string } }).feedback.id;
  };
  return { call, items, add };
}

describe.each([["a raw handler reading resourceContext", RAW], ["a LangGraph filter applied by applyLangGraphFilter", FILTER]])("%s", (_name, source) => {
  it("a user scoped to thread A gets 404 adding feedback to a run on thread B, and nothing is stored", async () => {
    const f = await fixture(source);
    const before = await f.items("bob", "run-b");
    const denied = await f.call("alice", "POST", "run-b");
    expect(denied.status).toBe(404);
    await denied.text();
    expect(await f.items("bob", "run-b")).toEqual(before);
    expect(before).toEqual([]);
  }, 60_000);

  it("a user scoped to thread A gets 404 listing the feedback of a run on thread B", async () => {
    const f = await fixture(source);
    await f.add("bob", "run-b");
    const denied = await f.call("alice", "GET", "run-b");
    expect(denied.status).toBe(404);
    expect(await denied.text()).not.toContain("thumbs");
  }, 60_000);

  it("a user scoped to thread A gets 404 deleting feedback on a run on thread B, and the item stays", async () => {
    const f = await fixture(source);
    const id = await f.add("bob", "run-b");
    const denied = await f.call("alice", "DELETE", "run-b", `/${id}`);
    expect(denied.status).toBe(404);
    await denied.text();
    expect((await f.items("bob", "run-b")).map(item => item.id)).toEqual([id]);
  }, 60_000);

  it("a user adds, lists and deletes feedback on a run of their own thread", async () => {
    const f = await fixture(source);
    const id = await f.add("alice", "run-a");
    expect((await f.items("alice", "run-a")).map(item => item.id)).toEqual([id]);
    const deleted = await f.call("alice", "DELETE", "run-a", `/${id}`);
    expect(deleted.status).toBe(200);
    await deleted.text();
    expect(await f.items("alice", "run-a")).toEqual([]);
  }, 60_000);
});
