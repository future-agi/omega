// resolveInterrupt and getInterrupt through the real front, owner policy, Studio and SQLite store: an interrupt is
// owned through its run, and a refused interrupt answers exactly like an unknown one.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-interrupt-owner-deploy-token-0000000000000000000";
const at = "2026-01-01T00:00:00.000Z";
const notFound = (id: string) => ({ error: { code: "interrupt_not_found", message: `No interrupt has the id ${JSON.stringify(id)}` } });

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "interrupt-owner-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // Header identities are deterministic test credentials; the policy requires the persisted owner of the run's thread.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported') return { allow: true };
        return context.state === 'linked' && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-a", entryId: "greet", name: "alice", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.threads.link({ runId: "run-a", threadId: "thread-a", entryId: "greet", createdAt: at });
  // A stored interrupt row of alice's run (columns of studio_interrupts; Studio creates the same table).
  seed.sqlite.exec(`CREATE TABLE IF NOT EXISTS studio_interrupts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
    status TEXT NOT NULL, checkpoint_id TEXT NOT NULL, body_json TEXT NOT NULL, claim_id TEXT, resolution_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  seed.sqlite.prepare("INSERT INTO studio_interrupts (id, run_id, kind, key, status, checkpoint_id, body_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("intr-a", "run-a", "approval", "k1", "pending", "cp-1", "{}", at, at);
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>> };
  const call = (user: string, method: "GET" | "POST", id: string) => fetch(`${server.url}/studio/v1/interrupts/${encodeURIComponent(id)}${method === "POST" ? "/resolve" : ""}`, {
    method, headers: { "content-type": "application/json", "x-fixture-user": user }, ...(method === "POST" ? { body: JSON.stringify({ decision: "approve" }) } : {})
  });
  return { seen, call };
}

it("refuses a nonowner's resolve and read of a stored interrupt before forwarding, reading like an unknown interrupt", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const method of ["POST", "GET"] as const) {
    const denied = await f.call("bob", method, "intr-a");
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual(notFound("intr-a"));
    expect(f.seen.at(-1)).toMatchObject({ operationId: method === "POST" ? "resolveInterrupt" : "getInterrupt",
      resourceContext: { kind: "run", state: "linked", runId: "run-a", threadId: "thread-a", metadata: { owner: "alice" } } });
  }
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("owns a not-yet-stored interrupt through the run its id names, and refuses an unknown id the same way", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const derived = await f.call("bob", "POST", "run-a:approval:k2");
  expect(derived.status).toBe(404);
  expect(await derived.json()).toEqual(notFound("run-a:approval:k2"));
  const unknown = await f.call("bob", "POST", "nope");
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toEqual(notFound("nope"));
  expect(f.seen.at(-1)).toMatchObject({ operationId: "resolveInterrupt", resourceContext: { kind: "run", state: "missing" } });
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("admits the owner to her interrupt, stored or not yet stored", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const stored = await f.call("alice", "POST", "intr-a");
  expect(stored.status).not.toBe(403);
  const derived = await f.call("alice", "GET", "run-a:approval:k2");
  expect(derived.status).not.toBe(403);
  expect(forward).toHaveBeenCalledTimes(2);
}, 60_000);
