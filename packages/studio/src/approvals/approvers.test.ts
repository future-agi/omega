// Step approvers on serve: an approval step whose config names `approvers` takes a decision only from a listed caller
// (the serve auth user's identity or email, or the `user:<id>` receipt actor). Studio here runs in serve mode, in process,
// on a file-backed dev store, with the private headers the authenticated front sets (x-omega-actor, x-omega-auth-user)
// written by the test as the front would. Scripted workflows (no model). The refusal is the same on every decision
// route: /approvals/{id}/decide, /interrupts/{id}/resolve and the batch /interrupts/resolve.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApprovalDecided, type ApprovalList, type ApprovalRecordV1, type StudioErrorBody } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { encodeServeAuthUser, type ServeAuthUser } from "../receipts/auth-user.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const APPROVERS = ["alice", "carol@example.com"];

const gate = (id: string, approvers?: string | readonly string[]) => defineWorkflow({
  id, name: id,
  steps: [
    inputStep("input"),
    approvalStep("ship", { label: "Ship", approvalId: "ship", reason: "Shipping needs a named approver.", config: approvers === undefined ? {} : { approvers: typeof approvers === "string" ? approvers : [...approvers] } }),
    outputStep("final")
  ]
});
const gated = gate("gated", APPROVERS);
const misconfigured = gate("misconfigured", "alice");
const open = gate("open", undefined);
const app = createOmega({ trace: new InMemoryTraceSink() });
const entry = (definition: typeof gated) => ({
  id: definition.workflow.id, kind: "workflow" as const, label: definition.workflow.id,
  source: { module: `./entries/${definition.workflow.id}.ts`, export: "workflow" },
  body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

let storeDir = "";
/** Every byte the dev store holds on disk (the stores, their WAL and the audit file), as text. */
const storedText = () => readdirSync(storeDir, { recursive: true, withFileTypes: true }).filter((item) => item.isFile())
  .map((item) => readFileSync(path.join(item.parentPath, item.name)).toString("latin1")).join("\n");

async function serve(): Promise<StudioServerHandle> {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-approvers-"));
  const project: StudioProject = { name: "approvers-unit", root: dir, source: "manifest", secretValues: [], entries: [entry(gated), entry(misconfigured), entry(open)] };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ devStore, project, identity: { mode: "serve", deployment: null, authHandlers: false } });
  cleanups.push(async () => { await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true }); });
  storeDir = dir;
  return server;
}

/** The headers the front sets for an authenticated user: the receipt actor and, when given, the encoded serve auth user. */
function as(actor: string, user?: ServeAuthUser): Record<string, string> {
  if (user === undefined) return { "x-omega-actor": actor };
  const encoded = encodeServeAuthUser(user);
  if (!("value" in encoded)) throw new Error(`unencodable user: ${encoded.refused}`);
  return { "x-omega-actor": actor, "x-omega-auth-user": encoded.value };
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, {
    method,
    headers: { authorization: `Bearer ${server.token}`, ...PRESET_DECISION, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() as T };
}

async function waiting(server: StudioServerHandle, entryId: string): Promise<ApprovalRecordV1> {
  const run = await call(server, "POST", "/studio/v1/runs", { entry: entryId, input: { release: "1.2.0" } }, as("user:alice"));
  expect(run.status).toBe(200);
  expect(run.body.status).toBe("waiting");
  const list = await call<ApprovalList>(server, "GET", `/studio/v1/approvals?runId=${encodeURIComponent(run.body.id)}`, undefined, as("user:alice"));
  expect(list.body.approvals).toHaveLength(1);
  return list.body.approvals[0]!;
}

const notAllowed = (answer: { status: number; body: StudioErrorBody }) => {
  expect(answer.status).toBe(403);
  expect(answer.body.error).toMatchObject({
    code: "approval_not_allowed", details: { refusal: { code: "APPROVAL_NOT_ALLOWED", kind: "policy", cause: expect.any(String), next: expect.any(String) } }
  });
};

describe("step approvers on serve (scripted, deterministic: no model)", () => {
  it("shows the step's approvers on the record and refuses an unlisted caller on every decision route", async () => {
    const server = await serve();
    const approval = await waiting(server, "gated");
    expect(approval.whoMayDecide).toMatchObject({ roles: ["runs:update"], approvers: APPROVERS });
    const bob = as("user:bob", { identity: "bob", permissions: [], display: { name: "Bob" } });
    notAllowed(await call(server, "POST", `/studio/v1/approvals/${encodeURIComponent(approval.id)}/decide`, { decision: "approve" }, bob));
    notAllowed(await call(server, "POST", `/studio/v1/interrupts/${encodeURIComponent(approval.id)}/resolve`, { decision: "approve" }, bob));
    notAllowed(await call(server, "POST", "/studio/v1/interrupts/resolve", { resolutions: [{ interruptId: approval.id, decision: "approve" }] }, bob));
    // The operator key is no listed approver either.
    notAllowed(await call(server, "POST", `/studio/v1/approvals/${encodeURIComponent(approval.id)}/decide`, { decision: "approve" }, as("token")));
    // Nothing was decided and no receipt written.
    expect((await call<ApprovalRecordV1>(server, "GET", `/studio/v1/approvals/${encodeURIComponent(approval.id)}`, undefined, as("user:alice"))).body.status).toBe("pending");
    expect((await call(server, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(approval.id)}`, undefined, as("user:alice"))).body.receipts).toEqual([]);
  });

  it("admits a listed caller by receipt actor, and shows the serve user's display name on the record and later reads, storing none of it", async () => {
    const server = await serve();
    const approval = await waiting(server, "gated");
    const alice = as("user:alice", { identity: "alice", permissions: [], display: { name: "Alice Doe" } });
    const key = { "idempotency-key": "approvers-unit-key-1" };
    const decided = await call<ApprovalDecided>(server, "POST", `/studio/v1/approvals/${encodeURIComponent(approval.id)}/decide`, { decision: "approve" }, { ...alice, ...key });
    expect(decided.status).toBe(200);
    expect(decided.body.approval).toMatchObject({ status: "resolved", resolution: { decision: "approve", actor: { kind: "user", display: "Alice Doe", id: "user:alice" } } });
    const later = await call<ApprovalRecordV1>(server, "GET", `/studio/v1/approvals/${encodeURIComponent(approval.id)}`, undefined, as("user:bob"));
    expect(later.body.resolution?.actor).toEqual(decided.body.approval.resolution?.actor);
    const receipts = await call(server, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(approval.id)}`, undefined, alice);
    expect(JSON.stringify(receipts.body.receipts)).not.toContain("Alice Doe");
    // A replay answers the stored copy, which names the actor as the receipt does: serve stores no part of the serve user.
    const replay = await call<ApprovalDecided>(server, "POST", `/studio/v1/approvals/${encodeURIComponent(approval.id)}/decide`, { decision: "approve" }, { ...alice, ...key });
    expect(replay.status).toBe(200);
    expect(replay.body.approval.resolution?.actor).toEqual({ kind: "user", display: "alice", id: "user:alice" });
    const duplicate = await call<ApprovalDecided>(server, "POST", `/studio/v1/approvals/${encodeURIComponent(approval.id)}/decide`, { decision: "approve" }, { ...alice, "idempotency-key": "approvers-unit-key-2" });
    expect(duplicate.body).toMatchObject({ duplicate: true, approval: { resolution: { actor: { display: "Alice Doe" } } } });
    const stored = storedText();
    expect(stored).toContain("user:alice"); // the scan reads the receipts and rows
    expect(stored).not.toContain("Alice Doe");
  });

  it("admits a listed caller by the serve user's email through the interrupt route", async () => {
    const server = await serve();
    const approval = await waiting(server, "gated");
    const carol = as("user:carol-7", { identity: "carol-7", permissions: [], display: { email: "carol@example.com" } });
    const resolved = await call(server, "POST", `/studio/v1/interrupts/${encodeURIComponent(approval.id)}/resolve`, { decision: "approve" }, carol);
    expect(resolved.status).toBe(200);
    expect(resolved.body.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "approve", actor: "user:carol-7" } });
  });

  it("fails closed for an invalid approvers value, and keeps today's behaviour for a step with none", async () => {
    const server = await serve();
    const broken = await waiting(server, "misconfigured");
    notAllowed(await call(server, "POST", `/studio/v1/approvals/${encodeURIComponent(broken.id)}/decide`, { decision: "approve" }, as("user:alice")));
    const plain = await waiting(server, "open");
    expect(plain.whoMayDecide.approvers).toBeUndefined();
    const decided = await call<ApprovalDecided>(server, "POST", `/studio/v1/approvals/${encodeURIComponent(plain.id)}/decide`, { decision: "approve" }, as("user:bob"));
    expect(decided.status).toBe(200);
  });
});
