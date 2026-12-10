// Run control under a thread-scoped caller, through the real front, owner-filter policy, Studio and SQLite store: cancel,
// pause and a control resume of a run on a thread outside the caller's scope are answered exactly as for an unknown run id,
// and change nothing; a bulk cancel naming one foreign id is answered exactly as one naming a missing id, and cancels
// nothing. Delayed runs stay queued; no provider or network fixtures. Header identities are synthetic test credentials.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-run-control-scope-token-0000000000000000000000";
const at = "2026-01-01T00:00:00.000Z";

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-control-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // Every operation is allowed under the caller's owner scope: a thread-scoped caller.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => ({ allow: true, filter: { owner: request.principal.id } }) }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite"), seed = await StudioDevStore.open({ location: storePath });
  for (const who of ["alice", "bob"]) seed.threads.create({ id: `thread-${who}`, entryId: "greet", name: who, metadata: { owner: who }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const request = (user: string, route: string, body?: unknown) => fetch(`${server.url}/studio/v1${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-fixture-user": user, prefer: "respond-async" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
  });
  const create = async (user: string) => {
    const response = await request(user, `/threads/thread-${user}/runs`, { input: "hold", afterSeconds: 60, multitaskStrategy: "enqueue" });
    const body = await response.json(); expect(response.status, JSON.stringify(body)).toBe(202); return body.id as string;
  };
  const a = await create("alice"), b = await create("bob");
  const statusOf = async (user: string, id: string) => (await (await request(user, `/runs/${id}`)).json() as { status: string }).status;
  return { request, a, b, statusOf };
}

/** A response as status and body, with the run id named in it replaced, so a foreign id and an unknown id compare exactly. */
async function answer(response: Response, id: string) {
  const text = await response.text();
  return { status: response.status, body: text.split(id).join("<id>") };
}

const controls = [
  ["cancel", (id: string) => `/runs/${id}/cancel`, { reason: "wrong prompt" }],
  ["pause", (id: string) => `/runs/${id}/pause`, { reason: "look first" }],
  ["control resume", (id: string) => `/runs/${id}/resume`, { reason: "go on" }]
] as const;

it.each(controls)("%s of a run outside the caller's scope answers as an unknown run id and changes nothing", async (_name, route, body) => {
  const f = await fixture();
  const unknown = "run-control-scope-unknown-0001";
  const missing = await answer(await f.request("alice", route(unknown), body), unknown);
  expect(missing.status).toBe(404);
  const forward = vi.spyOn(proxy, "forwardRequest");
  const foreign = await answer(await f.request("alice", route(f.b), body), f.b);
  expect(foreign).toEqual(missing);
  expect(forward).not.toHaveBeenCalled();
  expect(await f.statusOf("bob", f.b)).toBe("queued");
  const view = await (await f.request("bob", `/runs/${f.b}`)).json() as Record<string, unknown>;
  expect(view).not.toHaveProperty("control");
}, 120_000);

it("a bulk cancel naming one foreign id answers exactly as one naming a missing id, and cancels nothing", async () => {
  const f = await fixture();
  const unknown = "run-control-scope-unknown-0002";
  const missing = await answer(await f.request("alice", "/runs/cancel", { runIds: [f.a, unknown], reason: "clean up" }), unknown);
  const foreign = await answer(await f.request("alice", "/runs/cancel", { runIds: [f.a, f.b], reason: "clean up" }), f.b);
  expect(foreign).toEqual(missing);
  expect(missing.status).toBe(404);
  expect(await f.statusOf("alice", f.a)).toBe("queued");
  expect(await f.statusOf("bob", f.b)).toBe("queued");
}, 120_000);

it("a scoped bulk cancel names in skipped[] only ids the caller sent, and leaves another scope's runs alone", async () => {
  const f = await fixture();
  const done = await f.request("alice", `/runs/${f.a}/cancel`, {});
  expect(done.status).toBe(200);
  const a2 = await (async () => {
    const response = await f.request("alice", "/threads/thread-alice/runs", { input: "hold", afterSeconds: 60, multitaskStrategy: "enqueue" });
    expect(response.status).toBe(202); return (await response.json()).id as string;
  })();
  const sent = [a2, f.a];
  const response = await f.request("alice", "/runs/cancel", { runIds: sent, reason: "clean up" });
  const body = await response.json() as { cancelled: string[]; skipped: Array<{ id?: string; runId?: string } | string> };
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.cancelled).toEqual([a2]);
  for (const skip of body.skipped) expect(sent).toContain(typeof skip === "string" ? skip : skip.id ?? skip.runId);
  expect(JSON.stringify(body)).not.toContain(f.b);
  const thread = await f.request("alice", "/runs/cancel", { threadId: "thread-alice", status: "all" });
  const threadBody = await thread.json() as { cancelled: string[]; skipped: unknown[] };
  expect(thread.status, JSON.stringify(threadBody)).toBe(200);
  expect(JSON.stringify(threadBody)).not.toContain(f.b);
  expect(await f.statusOf("bob", f.b)).toBe("queued");
}, 120_000);
