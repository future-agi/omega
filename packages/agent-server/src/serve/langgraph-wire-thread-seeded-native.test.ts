// The LangGraph-wire mount on a seeded thread that never ran: Studio's state read answers `state: null` with the native ThreadState
// (a Python LangGraph bridge seed). The serve fixture has only workflow entries, so the fetch below stands in for that bridge: the
// seed answers the thread and each state read of the seeded thread carries the native state. Refusals stay the mount's own decision.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioLangGraphThreadState } from "@omega/studio-protocol";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(extra: { auth?: string } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-thread-seeded-native-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (extra.auth !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }
    ], auth: { path: "./auth.mjs:auth" } }));
    await writeFile(path.join(dir, "auth.mjs"), extra.auth);
  }
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { "x-api-key": TOKEN }) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  return { server, call };
}

const NATIVE: StudioLangGraphThreadState = {
  values: { total: 5, note: "seeded" }, next: ["approve"],
  checkpoint: { thread_id: "t", checkpoint_ns: "", checkpoint_id: "sdk-2", checkpoint_map: null },
  metadata: { source: "update", step: 1, parents: {} }, created_at: "2026-01-01T00:00:00.000Z",
  parent_checkpoint: { thread_id: "t", checkpoint_ns: "", checkpoint_id: "sdk-1", checkpoint_map: null },
  tasks: [
    { id: "task-wait", name: "approve", path: ["__pregel_pull", "approve"], error: null, interrupts: [{ value: "approve?", id: "int-1" }], checkpoint: null, state: null, result: null },
    { id: "task-idle", name: "log", path: ["__pregel_pull", "log"], error: null, interrupts: [], checkpoint: null, state: null, result: null }
  ],
  interrupts: [{ value: "approve?", id: "int-1" }]
} as unknown as StudioLangGraphThreadState;
const INTERRUPTS = { "task-wait": [{ value: "approve?", id: "int-1" }] };

/**
 * Studio as a bridge seed leaves it, for thread `id` only: the seed answers the thread's own view (200), and a 200 state read answers
 * `state: null` with NATIVE. Every other request, and any non-200 answer, passes through. `reads` counts the state reads of `id`.
 */
function stubSeededStudio(id: string): { reads: number; restore: () => void } {
  const realFetch = globalThis.fetch;
  const stub = { reads: 0, restore: () => { globalThis.fetch = realFetch; } };
  cleanups.push(stub.restore);
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const { pathname } = new URL(url);
    if (pathname === `/studio/v1/threads/${id}/seed` && init?.method === "POST") {
      return realFetch(url.replace(/\/seed$/, ""), { method: "GET", headers: init.headers, signal: init.signal ?? null });
    }
    if (pathname === `/studio/v1/threads/${id}/state` && (init?.method ?? "GET") === "GET") {
      stub.reads += 1;
      const real = await realFetch(input, init);
      if (real.status !== 200) return real;
      return Response.json({ ...await real.json() as object, state: null, native: NATIVE });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  return stub;
}

describe("a seeded thread that never ran, on the LangGraph wire", () => {
  // Reference (langgraph-api 0.18.4): threads.create(supersteps=...) answers the thread object, its `values` and its `interrupts`
  // ({task id: [{value, id}]} for the tasks that wait) as the seed left them.
  it("WIRE-THREAD-CREATE-SUPERSTEPS-ANSWERS-INTERRUPTS: the seeded create answers the native values and interrupts from one state read", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const id = "66666666-6666-4666-8666-666666666666";
    const stub = stubSeededStudio(id);
    const answer = await call("POST", "/threads", { thread_id: id, metadata: { graph_id: "greet" }, supersteps: [{ updates: [{ values: { total: 5 }, as_node: "approve" }] }] });
    stub.restore();
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toMatchObject({ thread_id: id, values: NATIVE.values, interrupts: INTERRUPTS });
    expect(answer.json.interrupts).toEqual(INTERRUPTS);
    expect(stub.reads).toBe(1);
    expect(answer.text).not.toContain("sdk-");
  });

  // A policy that lets both callers list threads and refuses the Studio state read of any thread to `reader`.
  const READER_REFUSED = `
    export const auth = {
      authenticate: ({ headers }) => headers['x-api-key'] === 'k' ? { kind: 'user', id: 'u' } : headers['x-api-key'] === 'r' ? { kind: 'user', id: 'reader' } : undefined,
      auth: { '*': request => {
        const parts = request.pathname.split('/');
        const state = parts[3] === 'threads' && parts[5] === 'state' && request.method === 'GET';
        return state && request.principal.id === 'reader' ? { allow: false, status: 404, reason: 'PRIVATE state refusal' } : { allow: true };
      } }
    };
  `;

  it("WIRE-THREAD-SEARCH-SELECT-VALUES-NATIVE-SEEDED: select values shows a seeded thread's native values to a caller that may read its state, null to one refused", { timeout: 60_000 }, async () => {
    const { call } = await serve({ auth: READER_REFUSED });
    const id = (await call("POST", "/threads", { metadata: { probe: "seeded" } }, { "x-api-key": "k" })).json.thread_id as string;
    const stub = stubSeededStudio(id);
    const search = (key: string) => call("POST", "/threads/search", { metadata: { probe: "seeded" }, select: ["thread_id", "values"] }, { "x-api-key": key });
    const allowed = await search("k");
    const refused = await search("r");
    stub.restore();
    expect(allowed.status, allowed.text).toBe(200);
    expect(allowed.json).toEqual([{ thread_id: id, values: NATIVE.values }]);
    expect(refused.status, refused.text).toBe(200);
    expect(refused.json).toEqual([{ thread_id: id, values: null }]);
    expect(refused.text).not.toContain("total");
    expect(refused.text).not.toContain("PRIVATE");
    expect(stub.reads).toBe(1);
  });
});
