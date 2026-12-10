// resolveInterrupts through the real front, owner policy, Studio and SQLite store: every interrupt of a batch is
// authorized as its own resolve before anything is forwarded, and an admitted body is forwarded unchanged.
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
const TOKEN = "synthetic-interrupt-batch-owner-deploy-token-000000000000";
const at = "2026-01-01T00:00:00.000Z";
const notFound = (id: string) => ({ error: { code: "interrupt_not_found", message: `No interrupt has the id ${JSON.stringify(id)}` } });

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "interrupt-batch-owner-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported') return { allow: true };
        return context.state === 'linked' && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const [who, run, interrupt] of [["alice", "run-a", "intr-a"], ["bob", "run-b", "intr-b"]] as const) {
    seed.threads.create({ id: `thread-${who}`, entryId: "greet", name: who, metadata: { owner: who }, createdAt: at, updatedAt: at });
    seed.threads.link({ runId: run, threadId: `thread-${who}`, entryId: "greet", createdAt: at });
    seed.sqlite.exec(`CREATE TABLE IF NOT EXISTS studio_interrupts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
      status TEXT NOT NULL, checkpoint_id TEXT NOT NULL, body_json TEXT NOT NULL, claim_id TEXT, resolution_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    seed.sqlite.prepare("INSERT INTO studio_interrupts (id, run_id, kind, key, status, checkpoint_id, body_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(interrupt, run, "approval", "k1", "pending", "cp-1", "{}", at, at);
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  await importUserModule("./auth.mjs", dir);
  const batch = (user: string, body: string) => fetch(`${server.url}/studio/v1/interrupts/resolve`, {
    method: "POST", headers: { "content-type": "application/json", "x-fixture-user": user }, body
  });
  const ids = (...list: string[]) => JSON.stringify({ resolutions: list.map((interruptId) => ({ interruptId, decision: "approve" })) });
  return { batch, ids };
}

it("refuses a batch holding another user's interrupt before forwarding, reading like an unknown interrupt", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const mixed = await f.batch("bob", f.ids("intr-b", "intr-a"));
  expect(mixed.status).toBe(404);
  expect(await mixed.json()).toEqual(notFound("intr-a"));
  const unknown = await f.batch("bob", f.ids("intr-b", "nope"));
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toEqual(notFound("nope"));
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("refuses malformed, oversized and over-long batches before forwarding", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  expect((await f.batch("bob", "{")).status).toBe(400);
  expect((await f.batch("bob", JSON.stringify({ resolutions: [{ decision: "approve" }] }))).status).toBe(400);
  expect((await f.batch("bob", JSON.stringify({ resolutions: [] }))).status).toBe(400);
  expect((await f.batch("bob", f.ids(...Array.from({ length: 101 }, () => "intr-b")))).status).toBe(400);
  expect((await f.batch("bob", " ".repeat(1024 * 1024 + 1))).status).toBe(413);
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("forwards an owned batch once with its exact bytes, duplicates included", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const owned = f.ids("intr-b"), duplicated = f.ids("intr-b", "intr-b");
  await f.batch("bob", owned);
  await f.batch("bob", duplicated);
  expect(forward).toHaveBeenCalledTimes(2);
  expect(forward.mock.calls.map((call) => call[2].body?.toString("utf8"))).toEqual([owned, duplicated]);
}, 60_000);
