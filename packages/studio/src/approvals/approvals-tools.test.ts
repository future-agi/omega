// Tool approvals through /studio/v1/approvals, in process, on a file-backed dev store, with the Studio fixture's
// `support-tools` entry. Function model (deterministic): it calls the destructive `write_file` with the input's file
// and note. The fake detector: the file on disk holds exactly the merged (edited) arguments, and a `respond` writes
// nothing (writes.log stays empty) while the model is told the response and the run goes on.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withStudioToken, type ApprovalDecided, type ApprovalList, type ApprovalRecordV1, type StudioErrorBody } from "@omega/studio-protocol";
import { app as supportApp, OUTBOX_ENV, workflow as supportTools, WRITE_CALL_ID, WRITES_LOG } from "../../fixtures/studio-fixture/entries/support-tools.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(): Promise<{ server: StudioServerHandle; outbox: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-approvals-tools-"));
  const outbox = path.join(dir, "outbox");
  const previous = process.env[OUTBOX_ENV];
  process.env[OUTBOX_ENV] = outbox;
  const app = supportApp(studioRuntimeHooks());
  const project: StudioProject = {
    name: "approvals-tools-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{
      id: "support-tools", kind: "workflow", label: "Support tools", source: { module: "./entries/support-tools.ts", export: "workflow" },
      body: { workflow: supportTools.workflow, agents: [], tools: [], fixture: { workflow: supportTools.workflow, app, definition: supportTools } }
    }]
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ token: TOKEN, project, devStore });
  cleanups.push(async () => {
    await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env[OUTBOX_ENV]; else process.env[OUTBOX_ENV] = previous;
  });
  return { server, outbox };
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, headers: response.headers, body: await response.json() as T };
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

/** Starts a run in the background and returns once its write_file call waits, read as an approval. */
async function waitingCall(server: StudioServerHandle): Promise<{ runId: string; approval: ApprovalRecordV1 }> {
  const started = await call(server, "POST", "/studio/v1/runs", { entry: "support-tools", input: NOTE }, { prefer: "respond-async" });
  expect(started.status).toBe(202);
  const runId = started.body.id as string;
  const list = await poll(() => call<ApprovalList>(server, "GET", `/studio/v1/approvals?runId=${encodeURIComponent(runId)}&kind=tool`),
    (answer) => answer.body.approvals.length > 0, "the write_file approval");
  return { runId, approval: list.body.approvals[0]! };
}

const decide = <T = ApprovalDecided>(server: StudioServerHandle, id: string, body: unknown) =>
  call<T>(server, "POST", `/studio/v1/approvals/${encodeURIComponent(id)}/decide`, body);

const writes = (outbox: string) => existsSync(path.join(outbox, WRITES_LOG))
  ? readFileSync(path.join(outbox, WRITES_LOG), "utf8").split("\n").filter(Boolean)
  : [];

describe("tool approvals through /studio/v1/approvals (function model, deterministic)", () => {
  it("records a waiting tool call: kind tool, the four decisions, a deny that lets the run go on, and the call as subject", async () => {
    const { server } = await start();
    const { runId, approval } = await waitingCall(server);
    expect(approval).toMatchObject({
      schema: "omega.approval/v1", runId, kind: "tool", source: "studio", title: "Run write_file", risk: "high",
      allowed: ["approve", "deny", "edit", "respond"], onDeny: "continue", status: "pending",
      subject: { tool: "write_file", callId: WRITE_CALL_ID, arguments: { path: NOTE.file, content: NOTE.note } }
    });
    // Let the run finish so nothing waits when the server closes.
    expect((await decide(server, approval.id, { decision: "deny", reason: "Not today" })).status).toBe(200);
  });

  it("edit: the edited keys merge over the call's arguments, and the tool runs with exactly that", async () => {
    const { server, outbox } = await start();
    const { runId, approval } = await waitingCall(server);
    const edited = await decide(server, approval.id, { decision: "edit", edits: { content: "Edited by a person." } });
    expect(edited.status).toBe(200);
    expect(edited.body.approval).toMatchObject({ status: "resolved", resolution: { decision: "edit", edits: { content: "Edited by a person." } } });
    // The path came from the model's arguments, the content from the edit: the merged arguments reached the tool.
    expect(readFileSync(path.join(outbox, NOTE.file), "utf8")).toBe("Edited by a person.");
    expect(writes(outbox)).toEqual([NOTE.file]);
    const run = await poll(() => call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`), (answer) => answer.body.status !== "running", "the run");
    expect(run.body.status).toBe("succeeded");
    // The same edit again is a duplicate; another edit is a conflict.
    const again = await decide(server, approval.id, { decision: "edit", edits: { content: "Edited by a person." } });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, approval: { resolution: { decision: "edit" } } });
    const other = await decide<StudioErrorBody>(server, approval.id, { decision: "edit", edits: { content: "Again" } });
    expect(other.status).toBe(409);
    expect(other.body.error).toMatchObject({ code: "approval_already_decided", details: { refusal: { code: "APPROVAL_ALREADY_DECIDED" } } });
    expect(writes(outbox)).toEqual([NOTE.file]);
  });

  it("edit without edits is refused before anything runs", async () => {
    const { server, outbox } = await start();
    const { approval } = await waitingCall(server);
    const refused = await decide<StudioErrorBody>(server, approval.id, { decision: "edit" });
    expect([400, 422]).toContain(refused.status);
    expect(writes(outbox)).toEqual([]);
    expect((await decide(server, approval.id, { decision: "deny", reason: "Cleanup" })).status).toBe(200);
  });

  it("respond: the call does not run, the model is told the response, and the receipt and record keep it", async () => {
    const { server, outbox } = await start();
    const { runId, approval } = await waitingCall(server);
    const response = "Saved by hand already; nothing to write.";
    const responded = await decide(server, approval.id, { decision: "respond", response });
    expect(responded.status).toBe(200);
    expect(responded.body.approval).toMatchObject({ status: "resolved", resolution: { decision: "respond", response } });
    expect(writes(outbox)).toEqual([]);
    expect(existsSync(path.join(outbox, NOTE.file))).toBe(false);
    const run = await poll(() => call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`), (answer) => answer.body.status !== "running", "the run");
    expect(run.body.status).toBe("succeeded");
    // The function model repeats the tool result it got: the response.
    expect(JSON.stringify(run.body)).toContain(response);
    const receipts = await call(server, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(approval.id)}`);
    expect(receipts.body.receipts).toHaveLength(1);
    expect(receipts.body.receipts[0].detail).toMatchObject({ decision: "reject", response });
    // The interrupt route reads the same row: a reject that answered in words.
    const interrupt = await call(server, "GET", `/studio/v1/interrupts/${encodeURIComponent(approval.id)}`);
    expect(interrupt.body.resolution).toMatchObject({ decision: "reject", response });
  });

  it("refuses a response on a resolve that cannot carry one: with edits, or on approve", async () => {
    const { server, outbox } = await start();
    const { approval } = await waitingCall(server);
    const resolve = (body: unknown) => call<StudioErrorBody>(server, "POST", `/studio/v1/interrupts/${encodeURIComponent(approval.id)}/resolve`, body);
    const withEdits = await resolve({ decision: "reject", reason: "x", response: "Done by hand.", edits: { content: "y" } });
    expect(withEdits.status).toBe(422);
    const onApprove = await resolve({ decision: "approve", response: "Done by hand." });
    expect(onApprove.status).toBe(422);
    expect(onApprove.body.error.details).toMatchObject({ field: "response" });
    expect(writes(outbox)).toEqual([]);
    expect((await decide(server, approval.id, { decision: "deny", reason: "Cleanup" })).status).toBe(200);
  });
});
