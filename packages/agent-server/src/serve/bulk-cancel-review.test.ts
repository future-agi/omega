// Real owner-scoped front server; delayed deterministic workflow runs, no provider calls.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import type { StudioReceiptList } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "bulk-cancel-review-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
    auth: { '*': request => {
      if (request.operationId === 'listReceipts') return { allow: true, filter: { owner: request.principal.id } };
      const context = request.resourceContext;
      if (!context || context.kind === 'unsupported') return { allow: true };
      return (context.state === 'linked' || context.state === 'found') && context.metadata.owner === request.principal.id
        ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
    } }
  };`);
  const storePath = path.join(dir, "runs.sqlite"), seed = await StudioDevStore.open({ location: storePath });
  const at = "2026-01-01T00:00:00.000Z";
  for (const who of ["alice", "bob"]) seed.threads.create({
    id: `thread-${who}`, entryId: "greet", name: who, metadata: { owner: who, "omega:stamped": ["owner"] }, createdAt: at, updatedAt: at
  });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0,
    token: "synthetic-bulk-review-token-000000000000000000000000", storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const request = (user: string, route: string, body?: unknown) => fetch(server.url + "/studio/v1" + route, {
    method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-fixture-user": user, prefer: "respond-async" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const create = async (user: string) => {
    const response = await request(user, `/threads/thread-${user}/runs`, { input: "hold", afterSeconds: 60, multitaskStrategy: "enqueue" });
    expect(response.status).toBe(202); return (await response.json()).id as string;
  };
  return { request, create };
}

it("exposes resource-linked batch receipts only to the owning user", async () => {
  const f = await fixture(), a = await f.create("alice"), b = await f.create("alice"), other = await f.create("bob");
  const cancelled = await f.request("alice", "/runs/cancel", { runIds: [b, a] });
  expect(cancelled.status).toBe(200);
  const list = async (user: string) => (await (await f.request(user, "/receipts")).json() as StudioReceiptList).receipts;
  const own = (await list("alice")).filter(r => r.operationId === "cancelRuns");
  expect(own).toHaveLength(2);
  expect(own.map(r => r.runId)).toEqual([a, b]);
  for (const receipt of own) expect(receipt).toMatchObject({ action: "run.cancel", actor: "user:alice", threadId: "thread-alice" });
  expect((await list("bob")).filter(r => r.operationId === "cancelRuns")).toEqual([]);
  expect((await (await f.request("bob", `/runs/${other}`)).json()).status).toBe("queued");
}, 60_000);

it("rejects malformed Unicode in either selector before path encoding or forwarding", async () => {
  const f = await fixture(), id = await f.create("alice"), forward = vi.spyOn(proxy, "forwardRequest");
  for (const bad of ["\ud800", "\udfff"]) for (const [body, path] of [
    [{ runIds: [id, bad] }, "$.runIds[1]"], [{ threadId: bad, status: "all" }, "$.threadId"]
  ] as const) {
    const response = await f.request("alice", "/runs/cancel", body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { path } } });
  }
  expect(forward).not.toHaveBeenCalled();
  expect((await (await f.request("alice", `/runs/${id}`)).json()).status).toBe("queued");
}, 60_000);
