// The chat script approval bodies: each parser takes the documented shape and names the field it refuses, including any key
// it does not know; the OpenAPI document declares the four operations and the client checks a body before it sends it.
import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { StudioClient } from "./client/index.js";
import {
  isScriptApprovalId, parseScriptApprovalDecideRequest, parseScriptApprovalRegisterRequest, parseScriptApprovalWaitRequest,
  parseScriptApprovalWithdrawRequest, SCRIPT_APPROVAL_TEXT_LIMIT, scriptApprovalRefusalError
} from "./script-approvals.js";
import { parseStudioScriptRunEvent } from "./script-run.js";

const NONCE = "n".repeat(43);
const SHA = "a".repeat(64);
const subject = { label: "Orchestration script · 12 bytes · 1 line", bytes: 12, lines: 1, text: "return 1 + 1" };
const register = { sessionId: "session-1", sessionNonce: NONCE, subjectSha256: SHA, ttlMs: 600_000, subject };
const refused = (result: { ok: boolean }) => (result as { ok: false; field: string }).field;

describe("register body", () => {
  it("takes the documented shape and keeps an optional thread id and name", () => {
    expect(parseScriptApprovalRegisterRequest(register)).toEqual({ ok: true, value: register });
    const named = { ...register, threadId: "t-1", subject: { ...subject, name: "scripts/fan-out.js" } };
    expect(parseScriptApprovalRegisterRequest(named)).toEqual({ ok: true, value: named });
  });
  it("refuses an unknown key at any level, naming it", () => {
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, actor: "x" }))).toBe("actor");
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, subject: { ...subject, env: {} } }))).toBe("subject.env");
  });
  it("needs exactly one of text and textWithheld", () => {
    const { text: _text, ...none } = subject;
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, subject: none }))).toBe("subject.text");
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, subject: { ...subject, textWithheld: "too_large" } }))).toBe("subject.text");
    expect(parseScriptApprovalRegisterRequest({ ...register, subject: { ...none, textWithheld: "unmaskable" } }).ok).toBe(true);
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, subject: { ...none, textWithheld: "other" } }))).toBe("subject.textWithheld");
  });
  it("bounds the text at 16384 UTF-8 bytes, counting bytes and not characters", () => {
    const edge = "é".repeat(SCRIPT_APPROVAL_TEXT_LIMIT / 2);
    expect(parseScriptApprovalRegisterRequest({ ...register, subject: { ...subject, text: edge } }).ok).toBe(true);
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, subject: { ...subject, text: `${edge}x` } }))).toBe("subject.text");
  });
  it("bounds the nonce, the sha, the ttl and the session id", () => {
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, sessionNonce: "short" }))).toBe("sessionNonce");
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, sessionNonce: `${NONCE}!` }))).toBe("sessionNonce");
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, subjectSha256: "A".repeat(64) }))).toBe("subjectSha256");
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, ttlMs: 999 }))).toBe("ttlMs");
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, ttlMs: 86_400_001 }))).toBe("ttlMs");
    expect(parseScriptApprovalRegisterRequest({ ...register, ttlMs: 1000 }).ok).toBe(true);
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, sessionId: "" }))).toBe("sessionId");
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, sessionId: "s".repeat(201) }))).toBe("sessionId");
    expect(refused(parseScriptApprovalRegisterRequest([]))).toBe("$");
  });
  it("keeps the label to one line", () => {
    expect(refused(parseScriptApprovalRegisterRequest({ ...register, subject: { ...subject, label: "a\nb" } }))).toBe("subject.label");
  });
});

describe("wait, decide and withdraw bodies", () => {
  it("wait takes waitMs from 0 to 25000", () => {
    expect(parseScriptApprovalWaitRequest({ sessionNonce: NONCE, subjectSha256: SHA, waitMs: 0 }).ok).toBe(true);
    expect(parseScriptApprovalWaitRequest({ sessionNonce: NONCE, subjectSha256: SHA, waitMs: 25_000 }).ok).toBe(true);
    expect(refused(parseScriptApprovalWaitRequest({ sessionNonce: NONCE, subjectSha256: SHA, waitMs: 25_001 }))).toBe("waitMs");
    expect(refused(parseScriptApprovalWaitRequest({ sessionNonce: NONCE, subjectSha256: SHA }))).toBe("waitMs");
    expect(refused(parseScriptApprovalWaitRequest({ sessionNonce: NONCE, subjectSha256: SHA, waitMs: 1, extra: 1 }))).toBe("extra");
  });
  it("decide takes approve or deny and an optional reason", () => {
    expect(parseScriptApprovalDecideRequest({ sessionNonce: NONCE, subjectSha256: SHA, decision: "approve" })).toEqual({
      ok: true, value: { sessionNonce: NONCE, subjectSha256: SHA, decision: "approve" }
    });
    expect(parseScriptApprovalDecideRequest({ sessionNonce: NONCE, subjectSha256: SHA, decision: "deny", reason: "no" }).ok).toBe(true);
    expect(refused(parseScriptApprovalDecideRequest({ sessionNonce: NONCE, subjectSha256: SHA, decision: "edit" }))).toBe("decision");
    expect(refused(parseScriptApprovalDecideRequest({ sessionNonce: NONCE, subjectSha256: SHA, decision: "deny", actor: "x" }))).toBe("actor");
  });
  it("withdraw takes the three chat reasons only", () => {
    for (const reason of ["chat_ended", "cancelled", "disconnected"]) expect(parseScriptApprovalWithdrawRequest({ sessionNonce: NONCE, reason }).ok).toBe(true);
    expect(refused(parseScriptApprovalWithdrawRequest({ sessionNonce: NONCE, reason: "expired" }))).toBe("reason");
  });
  it("names the approval id shape", () => {
    expect(isScriptApprovalId("osa-abcdefghijklmnop")).toBe(true);
    expect(isScriptApprovalId("osa-ABCDEFGHIJKLMNOP")).toBe(false);
    expect(isScriptApprovalId("osr-abcdefghijklmnop")).toBe(false);
  });
});

describe("refusal with this route's status", () => {
  it("keeps the code, kind and cause, and answers the status given", () => {
    const error = scriptApprovalRefusalError("APPROVAL_DECISION_NOT_ALLOWED", 403, { approvalId: "osa-x" }, "approval_not_allowed");
    expect(error.status).toBe(403);
    expect(error.code).toBe("approval_not_allowed");
    expect((error.details as { refusal: { code: string; kind: string } }).refusal).toMatchObject({ code: "APPROVAL_DECISION_NOT_ALLOWED", kind: "input" });
    expect(scriptApprovalRefusalError("APPROVAL_REASON_REQUIRED", 400).status).toBe(400);
  });
});

describe("the script.approval event", () => {
  const event = { kind: "script.approval", approver: "operator", decision: "approved", at: "2026-11-30T10:00:00.000Z", scriptSha256: SHA, bytes: 3, lines: 1 };
  it("takes approvedBy and surface, and keeps an event without them as it was", () => {
    expect(parseStudioScriptRunEvent(event)).toEqual({ ok: true, value: event });
    const withApprover = { ...event, approvedBy: "Ana", surface: "console" };
    expect(parseStudioScriptRunEvent(withApprover)).toEqual({ ok: true, value: withApprover });
  });
  it("bounds approvedBy to one line of at most 200 characters and surface to console or terminal", () => {
    expect((parseStudioScriptRunEvent({ ...event, approvedBy: "a".repeat(201) }) as { field: string }).field).toBe("approvedBy");
    expect((parseStudioScriptRunEvent({ ...event, approvedBy: "a\nb" }) as { field: string }).field).toBe("approvedBy");
    expect((parseStudioScriptRunEvent({ ...event, approvedBy: "" }) as { field: string }).field).toBe("approvedBy");
    expect((parseStudioScriptRunEvent({ ...event, surface: "slack" }) as { field: string }).field).toBe("surface");
  });
});

describe("the OpenAPI document and the client", () => {
  const doc = studioOpenApiDocument() as unknown as { paths: Record<string, Record<string, { operationId: string; responses: Record<string, unknown> }>>; components: { schemas: Record<string, { additionalProperties?: unknown }> } };
  it("declares the four operations with their paths", () => {
    const found = Object.entries(doc.paths).flatMap(([path, methods]) => Object.values(methods).map((operation) => [operation.operationId, path] as const));
    const table = Object.fromEntries(found);
    expect(table.registerScriptApproval).toBe("/studio/v1/script-approvals");
    expect(table.awaitScriptApproval).toBe("/studio/v1/script-approvals/{approvalId}/wait");
    expect(table.decideScriptApproval).toBe("/studio/v1/script-approvals/{approvalId}/decide");
    expect(table.withdrawScriptApproval).toBe("/studio/v1/script-approvals/{approvalId}/withdraw");
  });
  it("keeps every request body strict", () => {
    for (const name of ["ScriptApprovalRegisterRequest", "ScriptApprovalSubject", "ScriptApprovalWaitRequest", "ScriptApprovalDecideRequest", "ScriptApprovalWithdrawRequest"]) {
      expect(doc.components.schemas[name]?.additionalProperties).toBe(false);
    }
  });
  it("refuses a bad body before anything is sent", async () => {
    let sent = 0;
    const client = new StudioClient({ baseUrl: "http://127.0.0.1:1", token: "t", fetch: (async () => { sent += 1; return new Response("{}"); }) as typeof fetch });
    await expect(client.registerScriptApproval({ ...register, ttlMs: 1 })).rejects.toMatchObject({ status: 400, details: { field: "ttlMs" } });
    await expect(client.awaitScriptApproval("osa-abcdefghijklmnop", { sessionNonce: NONCE, subjectSha256: SHA, waitMs: 99_999 })).rejects.toMatchObject({ details: { field: "waitMs" } });
    expect(sent).toBe(0);
  });
});
