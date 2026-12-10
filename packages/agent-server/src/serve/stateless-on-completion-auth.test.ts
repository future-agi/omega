// A stateless run with `onCompletion: "keep"` creates a thread, so through the real front it must also pass
// `threads:create` (stamp included) before anything is created: a principal allowed runs:create but denied threads:create
// gets 403 for keep and 202/200 without it. Real front, proxy, Studio and SQLite store.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-stateless-keep-deployment-token-00000000";

const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: {
      'threads:create': request => request.principal.id === 'runner'
        ? { allow: false, status: 403, reason: 'No thread creation' } : { allow: true, metadata: { owner: request.principal.id } },
      '*': () => ({ allow: true })
    }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "stateless-keep-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const post = (route: string, user: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(`${server.url}/studio/v1/${route}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json", ...extra },
      body: JSON.stringify(body)
    });
  const threads = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.list(); } finally { store.close(); }
  };
  const runCount = async () => {
    const response = await fetch(`${server.url}/studio/v1/runs`, { headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": "alice" } });
    return ((await response.json()) as { total: number }).total;
  };
  // A chunked body has no Content-Length, so the front never reads it: it cannot decide threads:create for a keep.
  const chunked = (route: string, user: string, body: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    return fetch(`${server.url}/studio/v1/${route}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" },
      body: stream, duplex: "half"
    } as RequestInit);
  };
  return { post, threads, storePath, runCount, chunked };
}

const input = { name: "Ada" };

it("refuses keep with 403 and creates nothing when threads:create is denied, on every stateless start", async () => {
  const f = await fixture();
  for (const [route, body] of [
    ["runs", { input, onCompletion: "keep" }],
    ["runs/stream", { input, onCompletion: "keep" }],
    ["runs/batch", { runs: [{ input }, { input, onCompletion: "keep" }] }]
  ] as const) {
    // A client-sent decision header is never trusted.
    const refused = await f.post(route, "runner", body, { "x-omega-thread-create": "1" });
    expect(refused.status).toBe(403);
  }
  expect(await f.threads()).toHaveLength(0);
}, 60_000);

it("the same principal runs without keep, and an allowed principal keeps a thread stamped with its owner", async () => {
  const f = await fixture();
  expect((await f.post("runs", "runner", { input })).status).toBe(200);
  expect((await f.post("runs", "runner", { input, onCompletion: "delete" })).status).toBe(200);
  expect(await f.threads()).toHaveLength(0);
  const kept = await f.post("runs", "alice", { input, onCompletion: "keep" }, { "x-omega-thread-stamp": JSON.stringify({ owner: "mallory" }) });
  expect(kept.status).toBe(200);
  const run = await kept.json();
  expect(run.threadId).toEqual(expect.any(String));
  const store = await StudioDevStore.open({ location: f.storePath });
  try { expect(store.threads.get(run.threadId)?.metadata).toEqual({ owner: "alice", "omega:stamped": ["owner"] }); } finally { store.close(); }
}, 60_000);

it("refuses a keep the front could not read before starting anything, so a batch is all or nothing", async () => {
  const f = await fixture();
  const refused = await f.chunked("runs/batch", "alice", { runs: [{ input }, { input, onCompletion: "keep" }] });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: { code: "invalid_run" } });
  expect(await f.runCount()).toBe(0);
  expect(await f.threads()).toHaveLength(0);
  const single = await f.chunked("runs", "alice", { input, onCompletion: "keep" });
  expect(single.status).toBe(400);
  // The same body without keep is an ordinary run.
  expect((await f.chunked("runs", "alice", { input })).status).toBe(200);
}, 60_000);
