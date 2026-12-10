// r3 hardening of /studio/v1/approvals, through the real routes, in process, on a file-backed dev store. Scripted
// workflows and the Studio fixture's function-model `support-tools` entry (deterministic: no model is called). Under
// serve the test writes the private headers the authenticated front sets (x-omega-actor, x-omega-auth-user,
// x-omega-thread-scope / -stamp). Covers: the actor is the server's (a body actor is ignored); who may decide is checked
// before an Idempotency-Key replay, a duplicate answer and the 409; a foreign-scope id reads as an unknown one, byte for
// byte; the record carries the server's subjectSha256 and a decide on a changed subject is 409; edits only change the
// call's argument values; a decide past expiresAt is 409; content capture off withholds argument values on the stream too.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { approvalStep, canonicalJson, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as protocol from "@omega/studio-protocol";
import { APPROVAL_WITHHELD_LABEL, type ApprovalDecided, type ApprovalList, type ApprovalRecordV1, type StudioErrorBody } from "@omega/studio-protocol";
import { app as supportApp, OUTBOX_ENV, workflow as supportTools } from "../../fixtures/studio-fixture/entries/support-tools.js";
import type { StudioProject } from "../project/types.js";
import { encodeServeAuthUser, type ServeAuthUser } from "../receipts/auth-user.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";

const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };

const gate = (id: string, config: Record<string, unknown>) => defineWorkflow({
  id, name: id,
  steps: [inputStep("input"), approvalStep("ship", { label: "Ship", approvalId: "ship", reason: "Shipping needs a person.", config: config as never }), outputStep("final")]
});
const app = createOmega({ trace: new InMemoryTraceSink() });
const entry = (definition: ReturnType<typeof gate>, fixtureApp: unknown = app) => ({
  id: definition.workflow.id, kind: "workflow" as const, label: definition.workflow.id,
  source: { module: `./entries/${definition.workflow.id}.ts`, export: "workflow" },
  body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app: fixtureApp, definition } }
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

interface Started { readonly server: StudioServerHandle; readonly advance: (ms: number) => void }

async function start(options: { serve?: boolean; contentLane?: boolean; tools?: boolean; entries?: ReturnType<typeof gate>[] } = {}): Promise<Started> {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-approvals-r3-"));
  const entries: StudioProject["entries"][number][] = (options.entries ?? []).map((definition) => entry(definition));
  if (options.tools === true) {
    vi.stubEnv(OUTBOX_ENV, path.join(dir, "outbox"));
    entries.push({
      id: "support-tools", kind: "workflow", label: "Support tools", source: { module: "./entries/support-tools.ts", export: "workflow" },
      body: { workflow: supportTools.workflow, agents: [], tools: [], fixture: { workflow: supportTools.workflow, app: supportApp(studioRuntimeHooks()), definition: supportTools } }
    } as never);
  }
  const project: StudioProject = { name: "approvals-r3-unit", root: dir, source: "manifest", secretValues: [], entries };
  let offset = 0;
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), clock: () => new Date(Date.now() + offset) });
  const server = await startStudioServer({
    devStore, project, ...(options.contentLane === undefined ? {} : { contentLane: options.contentLane }),
    ...(options.serve === true ? { identity: { mode: "serve", deployment: null, authHandlers: false } } : {})
  });
  cleanups.push(async () => { await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true }); });
  return { server, advance: (ms) => { offset += ms; } };
}

/** The headers the front sets for an authenticated user. */
function as(actor: string, user?: ServeAuthUser): Record<string, string> {
  if (user === undefined) return { "x-omega-actor": actor };
  const encoded = encodeServeAuthUser(user);
  if (!("value" in encoded)) throw new Error(`unencodable user: ${encoded.refused}`);
  return { "x-omega-actor": actor, "x-omega-auth-user": encoded.value };
}

async function raw(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, {
    method,
    headers: { authorization: `Bearer ${server.token}`, ...PRESET_DECISION, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const answer = await raw(server, method, route, body, headers);
  return { status: answer.status, headers: answer.headers, body: JSON.parse(answer.text) as T };
}

const decidePath = (id: string) => `/studio/v1/approvals/${encodeURIComponent(id)}/decide`;

async function waiting(server: StudioServerHandle, entryId: string, headers: Record<string, string> = {}): Promise<ApprovalRecordV1> {
  const run = await call(server, "POST", "/studio/v1/runs", { entry: entryId, input: { release: "1.2.0" } }, headers);
  expect(run.status).toBe(200);
  expect(run.body.status).toBe("waiting");
  const list = await call<ApprovalList>(server, "GET", `/studio/v1/approvals?runId=${encodeURIComponent(run.body.id)}`, undefined, headers);
  expect(list.body.approvals).toHaveLength(1);
  return list.body.approvals[0]!;
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitingCall(server: StudioServerHandle): Promise<{ runId: string; approval: ApprovalRecordV1 }> {
  const started = await call(server, "POST", "/studio/v1/runs", { entry: "support-tools", input: NOTE }, { prefer: "respond-async" });
  expect(started.status).toBe(202);
  const runId = started.body.id as string;
  const list = await poll(() => call<ApprovalList>(server, "GET", `/studio/v1/approvals?runId=${encodeURIComponent(runId)}&kind=tool`),
    (answer) => answer.body.approvals.length > 0, "the write_file approval");
  return { runId, approval: list.body.approvals[0]! };
}

/** The server's subject hash, as every server computes it (studio-protocol approvalSubjectForHash, core canonicalJson). */
const subjectHash = (record: ApprovalRecordV1) => {
  const forHash = (protocol as unknown as { approvalSubjectForHash?: (value: unknown) => unknown }).approvalSubjectForHash;
  expect(typeof forHash).toBe("function");
  return createHash("sha256").update(canonicalJson(forHash!(record) as never)).digest("hex");
};

const notAllowed = (answer: { status: number; body: StudioErrorBody }) => {
  expect(answer.status).toBe(403);
  expect(answer.body.error).toMatchObject({ code: "approval_not_allowed", details: { refusal: { code: "APPROVAL_NOT_ALLOWED" } } });
};

describe("approvals r3 hardening (scripted and function model, deterministic: no model is called)", () => {
  it("R3-1: a body actor is ignored; the decision's actor is the server's", async () => {
    const { server } = await start({ serve: true, entries: [gate("open", {})] });
    const approval = await waiting(server, "open", as("user:alice"));
    const decided = await call<ApprovalDecided>(server, "POST", decidePath(approval.id),
      { decision: "approve", actor: { display: "CEO", id: "user:ceo", kind: "user" }, actorDisplay: "CEO", decidedBy: "ceo" }, as("user:bob"));
    expect(decided.status).toBe(200);
    expect(decided.body.approval.resolution?.actor).toMatchObject({ kind: "user", id: "user:bob" });
    expect(JSON.stringify(decided.body)).not.toContain("CEO");
  });

  it("R3-2: who may decide is checked before an Idempotency-Key replay, the duplicate answer and the 409", async () => {
    const { server } = await start({ serve: true, entries: [gate("gated", { approvers: ["alice"] })] });
    const approval = await waiting(server, "gated", as("user:alice"));
    const key = { "idempotency-key": "approvals-r3-key-1" };
    const decided = await call(server, "POST", decidePath(approval.id), { decision: "approve" }, { ...as("user:alice"), ...key });
    expect(decided.status).toBe(200);
    // The same key and body from a caller who may not decide: no replay of alice's answer.
    const replay = await call<StudioErrorBody>(server, "POST", decidePath(approval.id), { decision: "approve" }, { ...as("user:bob"), ...key });
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    notAllowed(replay);
    // The same decision (would be duplicate:true) and a different one (would be 409) from bob.
    notAllowed(await call(server, "POST", decidePath(approval.id), { decision: "approve" }, as("user:bob")));
    notAllowed(await call(server, "POST", decidePath(approval.id), { decision: "deny", reason: "No" }, as("user:bob")));
    // The operator key is a caller too.
    notAllowed(await call(server, "POST", decidePath(approval.id), { decision: "approve" }, { ...as("token"), ...key }));
  });

  it("R3-3: a foreign-scope approval id answers byte for byte as an unknown id on get and decide, and is absent from the list", async () => {
    const { server } = await start({ serve: true, entries: [gate("open", {})] });
    const owner = { workspace: "ws-a" }, other = { workspace: "ws-b" };
    const thread = await call(server, "POST", "/studio/v1/threads", { entryId: "open" }, { ...as("user:alice"), "x-omega-thread-stamp": JSON.stringify(owner) });
    expect(thread.status).toBe(201);
    const run = await call(server, "POST", `/studio/v1/threads/${encodeURIComponent(thread.body.id)}/runs`, { input: { release: "1" } },
      { ...as("user:alice"), "x-omega-thread-scope": JSON.stringify(owner), "x-omega-thread-create": "1" });
    expect(run.status).toBe(200);
    const mine = await call<ApprovalList>(server, "GET", "/studio/v1/approvals", undefined, { ...as("user:alice"), "x-omega-thread-scope": JSON.stringify(owner) });
    expect(mine.body.approvals).toHaveLength(1);
    const id = mine.body.approvals[0]!.id;
    const unknown = "x".repeat(id.length);
    const foreign = { ...as("user:mallory"), "x-omega-thread-scope": JSON.stringify(other) };
    const same = (a: Awaited<ReturnType<typeof raw>>, b: Awaited<ReturnType<typeof raw>>) => {
      expect(a.status).toBe(b.status);
      expect(a.headers.get("content-type")).toBe(b.headers.get("content-type"));
      expect(a.text).toBe(b.text.replaceAll(unknown, id));
    };
    same(await raw(server, "GET", `/studio/v1/approvals/${encodeURIComponent(id)}`, undefined, foreign),
      await raw(server, "GET", `/studio/v1/approvals/${unknown}`, undefined, foreign));
    same(await raw(server, "POST", decidePath(id), { decision: "approve" }, foreign), await raw(server, "POST", decidePath(unknown), { decision: "approve" }, foreign));
    const theirs = await call<ApprovalList>(server, "GET", "/studio/v1/approvals?status=all", undefined, foreign);
    expect(theirs.body.approvals.map((item) => item.id)).not.toContain(id);
    expect((await call<ApprovalRecordV1>(server, "GET", `/studio/v1/approvals/${encodeURIComponent(id)}`, undefined, as("user:alice"))).body.status).toBe("pending");
  });

  it("R3-4: under omega dev a step's approvers are checked against OMEGA_APPROVER", async () => {
    const { server } = await start({ entries: [gate("dana-only", { approvers: ["dana"] }), gate("erin-only", { approvers: ["erin"] })] });
    vi.stubEnv("OMEGA_APPROVER", "dana");
    const listed = await waiting(server, "dana-only");
    expect(listed.whoMayDecide.approvers).toEqual(["dana"]);
    expect((await call(server, "POST", decidePath(listed.id), { decision: "approve" })).status).toBe(200);
    notAllowed(await call(server, "POST", decidePath((await waiting(server, "erin-only")).id), { decision: "approve" }));
  });

  it("R3-5: every record carries the server's subjectSha256; a decide on a changed subject is 409; the answer re-shows the edited subject", async () => {
    const { server } = await start({ tools: true });
    const { approval } = await waitingCall(server);
    expect(approval.subjectSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(approval.subjectSha256).toBe(subjectHash(approval));
    const one = await call<ApprovalRecordV1>(server, "GET", `/studio/v1/approvals/${encodeURIComponent(approval.id)}`);
    expect(one.body.subjectSha256).toBe(approval.subjectSha256);
    const stale = "0".repeat(64);
    for (const body of [{ decision: "approve" }, { decision: "edit", edits: { content: "x" } }, { decision: "respond", response: "done" }]) {
      const changed = await call<StudioErrorBody>(server, "POST", decidePath(approval.id), { ...body, subjectSha256: stale });
      expect(changed.status).toBe(409);
      expect(changed.body.error).toMatchObject({ code: "approval_subject_changed", details: { refusal: { code: "APPROVAL_SUBJECT_CHANGED" } } });
    }
    // Edits change argument values only.
    for (const edits of [{ bogus: "x" }, { tool: "rm" }]) {
      const refused = await call<StudioErrorBody>(server, "POST", decidePath(approval.id), { decision: "edit", edits, subjectSha256: approval.subjectSha256 });
      expect(refused.status).toBe(422);
      expect(refused.body.error.details).toMatchObject({ refusal: { code: "APPROVAL_EDIT_NOT_ALLOWED" } });
    }
    const edited = await call<ApprovalDecided>(server, "POST", decidePath(approval.id), { decision: "edit", edits: { content: "Edited." }, subjectSha256: approval.subjectSha256 });
    expect(edited.status).toBe(200);
    expect(edited.body.approval.resolution?.edits).toEqual({ content: "Edited." });
    expect(edited.body.approval.subject.arguments).toEqual({ path: NOTE.file, content: "Edited." });
    expect(edited.body.approval.subjectSha256).toBe(subjectHash(edited.body.approval));
    expect(edited.body.approval.subjectSha256).not.toBe(approval.subjectSha256);
  });

  it("R3-6: a decide after times.expiresAt is 409 APPROVAL_EXPIRED and decides nothing", async () => {
    const { server, advance } = await start({ entries: [gate("expiring", { expiresAfterMs: 60_000 })] });
    const approval = await waiting(server, "expiring");
    expect(approval.times.expiresAt).toEqual(expect.any(String));
    advance(120_000);
    const late = await call<StudioErrorBody>(server, "POST", decidePath(approval.id), { decision: "approve" });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatchObject({ code: "approval_expired", details: { refusal: { code: "APPROVAL_EXPIRED" } } });
    expect((await call(server, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(approval.id)}`)).body.receipts).toEqual([]);
  });

  it("R3-7: with content capture off the record and the approvals stream withhold argument values (keys stay)", async () => {
    const { server } = await start({ tools: true, contentLane: false });
    const { approval } = await waitingCall(server);
    expect(approval.subject.arguments).toEqual({ path: APPROVAL_WITHHELD_LABEL, content: APPROVAL_WITHHELD_LABEL });
    const response = await fetch(`${server.url}/studio/v1/approvals/stream`, { headers: { authorization: `Bearer ${server.token}` } });
    const reader = response.body!.getReader();
    let text = "";
    try {
      while (!text.includes("studio.replayed")) { const next = await reader.read(); if (next.done) break; text += new TextDecoder().decode(next.value); }
    } finally { await reader.cancel(); }
    expect(text).toContain("approval.requested");
    expect(text).not.toContain(NOTE.note);
    expect(text).toContain(APPROVAL_WITHHELD_LABEL);
    expect((await call(server, "POST", decidePath(approval.id), { decision: "deny", reason: "Cleanup" })).status).toBe(200);
  });
});
