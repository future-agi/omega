// Step approvers through the real front, an allow-all auth policy, Studio and one SQLite store: an approval step whose
// config names `approvers` takes a decision only from a listed user, on /studio/v1/approvals/{id}/decide and on
// /studio/v1/interrupts/{id}/resolve alike (403 APPROVAL_NOT_ALLOWED), and the decided record names the user by the
// display name the authenticate hook gave. Scripted workflow (no model); header identities are deterministic test credentials.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { serveGroupOf } from "./disabled-groups.js";
import { startsRun } from "./front-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-approvals-approvers-deploy-token-00000000000000";

const at = "2026-01-01T00:00:00.000Z";

/** `owner`: the policy admits only the persisted owner of the run's thread, and alice's run has one stored interrupt row. */
async function fixture(owner = false) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "approvals-approvers-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries", "gated.ts"), `
    import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
    export const workflow = defineWorkflow({ id: "gated", name: "Gated", steps: [inputStep("input"),
      approvalStep("ship", { label: "Ship", approvalId: "ship", reason: "Shipping needs a named approver.", config: { approvers: ["alice"] } }),
      outputStep("final")] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "gated", kind: "workflow", module: "./entries/gated.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    const names = { alice: 'Alice Doe', bob: 'Bob Roe' };
    export const auth = {
      authenticate: ({ headers }) => {
        const id = headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice';
        return { kind: 'user', id, attributes: { name: names[id] } };
      },
      auth: { '*': request => {
        const context = request.resourceContext;
        if (!${owner} || !context || context.kind === 'unsupported') return { allow: true };
        return context.state === 'linked' && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  if (owner) {
    const seed = await StudioDevStore.open({ location: path.join(dir, "runs.sqlite") });
    seed.threads.create({ id: "thread-a", entryId: "gated", name: "alice", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
    seed.threads.link({ runId: "run-a", threadId: "thread-a", entryId: "gated", createdAt: at });
    seed.sqlite.exec(`CREATE TABLE IF NOT EXISTS studio_interrupts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
      status TEXT NOT NULL, checkpoint_id TEXT NOT NULL, body_json TEXT NOT NULL, claim_id TEXT, resolution_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    seed.sqlite.prepare("INSERT INTO studio_interrupts (id, run_id, kind, key, status, checkpoint_id, body_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("intr-a", "run-a", "approval", "k1", "pending", "cp-1", "{}", at, at);
    seed.close();
  }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (user: string, method: "GET" | "POST", route: string, body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    return { status: response.status, body: await response.json() as any };
  };
  return { call };
}

it("refuses an unlisted user's decision on a step with approvers (403 APPROVAL_NOT_ALLOWED) and admits a listed one", async () => {
  const f = await fixture();
  const run = await f.call("alice", "POST", "/studio/v1/runs", { entry: "gated", input: "release 1.2.0" });
  expect(run.status).toBe(200);
  expect(run.body.status).toBe("waiting");
  const list = await f.call("alice", "GET", `/studio/v1/approvals?runId=${encodeURIComponent(run.body.id)}`);
  expect(list.status).toBe(200);
  expect(list.body.approvals).toHaveLength(1);
  const approval = list.body.approvals[0];
  expect(approval).toMatchObject({ kind: "interrupt", status: "pending", whoMayDecide: { approvers: ["alice"] } });
  const refusal = { code: "approval_not_allowed", details: { refusal: { code: "APPROVAL_NOT_ALLOWED", kind: "policy" } } };
  const decide = await f.call("bob", "POST", `/studio/v1/approvals/${encodeURIComponent(approval.id)}/decide`, { decision: "approve" });
  expect(decide.status).toBe(403);
  expect(decide.body.error).toMatchObject(refusal);
  const resolve = await f.call("bob", "POST", `/studio/v1/interrupts/${encodeURIComponent(approval.id)}/resolve`, { decision: "approve" });
  expect(resolve.status).toBe(403);
  expect(resolve.body.error).toMatchObject(refusal);
  const decided = await f.call("alice", "POST", `/studio/v1/approvals/${encodeURIComponent(approval.id)}/decide`, { decision: "approve" });
  expect(decided.status).toBe(200);
  expect(decided.body.approval).toMatchObject({ status: "resolved", resolution: { decision: "approve", actor: { kind: "user", display: "Alice Doe" } } });
  const read = await f.call("bob", "GET", `/studio/v1/approvals/${encodeURIComponent(approval.id)}`);
  expect(read.status).toBe(200);
  expect(read.body.resolution.actor.display).toBe("Alice Doe");
}, 60_000);

it("classifies the approvals routes like the interrupt routes: reads, the stream, and a decision that continues a run", () => {
  expect(serveActionOf("listApprovals")).toEqual(serveActionOf("listInterrupts"));
  expect(serveActionOf("streamApprovals")).toEqual(serveActionOf("streamInterrupts"));
  expect(serveActionOf("getApproval")).toEqual(serveActionOf("getInterrupt"));
  expect(serveActionOf("decideApproval")).toEqual({ resource: "runs", action: "update" });
  expect(startsRun("POST", "/studio/v1/approvals/a-1/decide")).toBe(true);
  expect(startsRun("GET", "/studio/v1/approvals/a-1")).toBe(false);
  for (const pathname of ["/studio/v1/approvals", "/studio/v1/approvals/stream", "/studio/v1/approvals/a-1/decide"]) {
    expect(serveGroupOf(pathname, "studio")).toEqual(["runs"]);
  }
});

it("owns an approval through its run: a nonowner's read and decide read like an unknown approval", async () => {
  const f = await fixture(true);
  const notFound = { error: { code: "approval_not_found", message: 'No approval has the id "intr-a"' } };
  for (const [method, route, body] of [["GET", "/studio/v1/approvals/intr-a", undefined], ["POST", "/studio/v1/approvals/intr-a/decide", { decision: "approve" }]] as const) {
    const forward = vi.spyOn(proxy, "forwardRequest");
    const denied = await f.call("bob", method, route, body);
    expect([method, denied.status]).toEqual([method, 404]);
    expect(denied.body).toEqual(notFound);
    expect(forward).not.toHaveBeenCalled();
    const owner = await f.call("alice", method, route, body);
    expect(owner.status).not.toBe(403);
    expect(forward).toHaveBeenCalledTimes(1);
    forward.mockRestore();
  }
}, 60_000);
