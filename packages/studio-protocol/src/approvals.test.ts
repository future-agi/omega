import { describe, expect, it } from "vitest";
import {
  APPROVAL_RECORD_SCHEMA, APPROVAL_RESPONSE_LIMIT, APPROVAL_WITHHELD_LABEL, approvalActorOf, approvalDecideToResolve, approvalEventOf,
  approvalOutcomeLine, approvalRefusalError, parseApprovalDecideRequest, parseStudioInterruptResolveRequest, sameApprovalDecision,
  StudioProtocolError, toApprovalRecord, type ApprovalDecideRequest, type StudioInterrupt, type StudioInterruptResolution
} from "./index.js";
import * as r3 from "./index.js";
import { decideApproval, getApproval, listApprovals, StudioClient, StudioClientError, streamApprovals } from "./client/index.js";

const at = "2026-11-29T10:00:00.000Z";

function interrupt(overrides: Partial<StudioInterrupt> = {}): StudioInterrupt {
  return {
    id: "int-1", runId: "run-1", threadId: "thread-1", entryId: "entry", workflowId: "wf", kind: "approval", nodeId: "gate",
    label: "Ship it", key: "gate", checkpointId: "cp-1", reason: "Release needs a yes.", input: { version: "1.2.0" },
    answerSchema: null, breakpoint: null, decisions: ["approve", "reject"], status: "pending", createdAt: at, updatedAt: at,
    expiresAt: null, resolution: null, ...overrides
  };
}

function toolInterrupt(overrides: Partial<StudioInterrupt> = {}): StudioInterrupt {
  return interrupt({
    kind: "tool", nodeId: "agent", label: null, reason: "send_email writes outside the run.", input: { to: "a@example.test", body: "hi" },
    tool: { toolName: "send_email", callId: "call-1", inputSchema: null, tag: "writes", risk: null }, ...overrides
  });
}

function resolution(overrides: Partial<StudioInterruptResolution> = {}): StudioInterruptResolution {
  return { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: "2026-11-29T10:05:00.000Z", receiptId: "rcpt-1", ...overrides };
}

function refusalOf(run: () => unknown): StudioProtocolError {
  try { run(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a StudioProtocolError");
}

describe("toApprovalRecord from a Studio interrupt", () => {
  it("maps a pending approval step onto the record fields", () => {
    expect(toApprovalRecord({ studio: interrupt() })).toEqual({
      schema: APPROVAL_RECORD_SCHEMA, id: "int-1", runId: "run-1", threadId: "thread-1", kind: "interrupt", source: "studio",
      title: "Approve Ship it", detail: "Release needs a yes. Deny stops the run.", subject: { nodeId: "gate", label: "Ship it" },
      allowed: ["approve", "deny"], onDeny: "stop_run", whoMayDecide: { roles: ["runs:update"] }, status: "pending",
      times: { requestedAt: at }, links: { run: "/studio/v1/runs/run-1", chat: "/studio/v1/threads/thread-1" }
    });
  });

  it("maps a tool call with its arguments, risk and continue-on-deny", () => {
    const record = toApprovalRecord({ studio: toolInterrupt() });
    expect(record).toMatchObject({
      kind: "tool", title: "Run send_email", risk: "medium", allowed: ["approve", "deny", "edit", "respond"], onDeny: "continue",
      subject: { tool: "send_email", callId: "call-1", arguments: { to: "a@example.test", body: "hi" }, nodeId: "agent" },
      detail: "send_email writes outside the run. Deny returns a declined result to the model and the run goes on."
    });
    expect(Object.hasOwn(record.subject, "label")).toBe(false);
  });

  it.each([
    [{ tag: "destructive" as const, risk: null }, "high"], [{ tag: "read-only" as const, risk: null }, "low"],
    [{ tag: "read-only" as const, risk: "high" }, "high"], [{ tag: null, risk: "unknown" }, undefined]
  ])("derives tool risk from %j", (tool, risk) => {
    const record = toApprovalRecord({ studio: toolInterrupt({ tool: { toolName: "t", callId: "c", inputSchema: null, ...tool } }) });
    expect(record.risk).toBe(risk);
  });

  it("maps wait and breakpoint kinds without a deny", () => {
    const wait = toApprovalRecord({ studio: interrupt({ kind: "wait", label: null, nodeId: "ask", decisions: ["answer"] }) });
    expect(wait).toMatchObject({ kind: "interrupt", title: "Answer ask", allowed: ["answer"], detail: "Release needs a yes." });
    expect(Object.hasOwn(wait, "onDeny")).toBe(false);
    const pause = toApprovalRecord({ studio: interrupt({ kind: "breakpoint", label: "Final", decisions: ["continue"] }) });
    expect(pause).toMatchObject({ kind: "studio-decision", title: "Continue past Final", allowed: ["continue"] });
    expect(Object.hasOwn(pause, "onDeny")).toBe(false);
  });

  it("applies options: onDeny, approvers, roles, channel", () => {
    const record = toApprovalRecord({ studio: interrupt() }, { onDeny: "branch", approvers: ["ana"], roles: ["runs:approve"], channel: "slack" });
    expect(record.onDeny).toBe("branch");
    expect(record.detail).toBe("Release needs a yes. Deny takes the step's reject branch.");
    expect(record.whoMayDecide).toEqual({ roles: ["runs:approve"], approvers: ["ana"], channel: "slack" });
  });

  it("reads a pending approval past expiresAt as expired only when now is given", () => {
    const pending = interrupt({ expiresAt: "2026-11-29T11:00:00.000Z" });
    expect(toApprovalRecord({ studio: pending }).status).toBe("pending");
    expect(toApprovalRecord({ studio: pending }, { now: "2026-11-29T10:59:59.000Z" }).status).toBe("pending");
    expect(toApprovalRecord({ studio: pending }, { now: "2026-11-29T11:00:00.000Z" }).status).toBe("expired");
    expect(toApprovalRecord({ studio: pending }).times).toEqual({ requestedAt: at, expiresAt: "2026-11-29T11:00:00.000Z" });
  });

  it("maps a reject to a deny with its reason, actor and receipt", () => {
    const record = toApprovalRecord({ studio: interrupt({ status: "resolved", resolution: resolution({ decision: "reject", reason: "Not today" }) }) });
    expect(record.status).toBe("resolved");
    expect(record.times.decidedAt).toBe("2026-11-29T10:05:00.000Z");
    expect(record.resolution).toEqual({ decision: "deny", reason: "Not today", actor: { kind: "user", display: "local user", id: "local" }, receiptId: "rcpt-1" });
  });

  it("maps an approve with edits to an edit of the changed keys", () => {
    const record = toApprovalRecord({ studio: toolInterrupt({ status: "resolved",
      resolution: resolution({ edits: { to: "b@example.test", body: "hi" } }) }) }, { actorDisplay: "Ana" });
    expect(record.resolution).toEqual({ decision: "edit", edits: { to: "b@example.test" }, actor: { kind: "user", display: "Ana", id: "local" }, receiptId: "rcpt-1" });
  });

  it("maps a reject with a response to respond, an answer to answer, a continue to continue", () => {
    const respond = toApprovalRecord({ studio: toolInterrupt({ status: "resolved",
      resolution: resolution({ decision: "reject", reason: "Responded instead of running", response: "Use the draft folder." }) }) });
    expect(respond.resolution).toMatchObject({ decision: "respond", response: "Use the draft folder.", reason: "Responded instead of running" });
    const answer = toApprovalRecord({ studio: interrupt({ kind: "wait", decisions: ["answer"], status: "resolved",
      resolution: resolution({ decision: "answer", answer: "blue" }) }) });
    expect(answer.resolution).toMatchObject({ decision: "answer", answer: "blue", response: "blue" });
    const object = toApprovalRecord({ studio: interrupt({ kind: "wait", decisions: ["answer"], status: "resolved",
      resolution: resolution({ decision: "answer", answer: { n: 1 } }) }) });
    expect(object.resolution).toMatchObject({ decision: "answer", answer: { n: 1 } });
    expect(Object.hasOwn(object.resolution ?? {}, "response")).toBe(false);
    const go = toApprovalRecord({ studio: interrupt({ kind: "breakpoint", decisions: ["continue"], status: "resolved",
      resolution: resolution({ decision: "continue" }) }) });
    expect(go.resolution?.decision).toBe("continue");
  });

  it("withholds argument and edit values when content capture is off, keeping keys", () => {
    const record = toApprovalRecord({ studio: toolInterrupt({ status: "resolved", resolution: resolution({ edits: { to: "b@example.test", body: "hi" } }) }) },
      { contentCapture: false });
    expect(record.subject.arguments).toEqual({ to: APPROVAL_WITHHELD_LABEL, body: APPROVAL_WITHHELD_LABEL });
    expect(record.resolution?.edits).toEqual({ to: APPROVAL_WITHHELD_LABEL });
  });

  it("keeps a withdrawn status and omits the chat link without a thread", () => {
    const record = toApprovalRecord({ studio: interrupt({ status: "withdrawn", threadId: null }) });
    expect(record.status).toBe("withdrawn");
    expect(record.links).toEqual({ run: "/studio/v1/runs/run-1" });
    expect(Object.hasOwn(record, "threadId")).toBe(false);
  });
});

describe("toApprovalRecord from other sources", () => {
  it("maps a core workflow approval request", () => {
    const record = toApprovalRecord({ workflow: {
      id: "run-9:gate", runId: "run-9", workflowId: "wf", traceId: "tr", checkpointId: "cp", checkpointCreatedAt: at, nodeId: "gate",
      approvalId: "gate", reason: "Needs a yes.", input: {}, runCreatedAt: at, runUpdatedAt: at, expiresAt: "2026-11-30T00:00:00.000Z"
    } });
    expect(record).toMatchObject({ id: "run-9:gate", runId: "run-9", kind: "interrupt", source: "core", title: "Approve gate",
      allowed: ["approve", "deny"], onDeny: "stop_run", status: "pending", subject: { nodeId: "gate" },
      times: { requestedAt: at, expiresAt: "2026-11-30T00:00:00.000Z" } });
  });

  it("maps a chat script confirm to an orchestration-script record", () => {
    const record = toApprovalRecord({ chat: { id: "c1", runId: "run-c", threadId: "chat-1", requestedAt: at, command: "Run the plan script",
      risk: "moderate", script: { sha256: "ab".repeat(32), bytes: 120, lines: 6 } } });
    expect(record).toMatchObject({ kind: "orchestration-script", source: "chat", risk: "medium", allowed: ["approve", "deny"], onDeny: "continue",
      subject: { script: { sha256: "ab".repeat(32), bytes: 120, lines: 6 } }, threadId: "chat-1", status: "pending" });
  });

  it("maps a chat command confirm to a tool record", () => {
    const record = toApprovalRecord({ chat: { id: "c2", runId: "run-c", requestedAt: at, command: "rm -rf build", risk: "critical", tool: "shell" } });
    expect(record).toMatchObject({ kind: "tool", title: "Run rm -rf build", risk: "high", subject: { tool: "shell" } });
  });

  it("maps a channel approval with its channel, approvers and decision", () => {
    const record = toApprovalRecord({ channel: { id: "a1", runId: "run-s", threadId: "t-s", nodeId: "gate", label: null, reason: "Deploy?",
      status: "resolved", entryId: "e", decisions: ["approve", "reject"], channel: "slack", approvers: ["U1"],
      resolution: { decision: "reject", resolvedAt: at, reason: "Denied in Slack by Ana", actor: "user:channel:slack:T1:U1" } } });
    expect(record).toMatchObject({ source: "channel", kind: "interrupt", title: "Approve gate", allowed: ["approve", "deny"],
      whoMayDecide: { approvers: ["U1"], channel: "slack" }, status: "resolved",
      resolution: { decision: "deny", reason: "Denied in Slack by Ana", actor: { kind: "user", display: "U1 (slack)" } } });
  });
});

describe("approvalActorOf", () => {
  it.each([
    ["local", { kind: "user", display: "local user", id: "local" }],
    ["user:channel:slack:T1:U42", { kind: "user", display: "U42 (slack)", id: "user:channel:slack:T1:U42" }],
    ["user:ana@example.test", { kind: "user", display: "ana@example.test", id: "user:ana@example.test" }],
    ["token", { kind: "operator", display: "operator key", id: "token" }],
    ["service", { kind: "system", display: "service", id: "service" }],
    ["dispatch:nightly", { kind: "agent", display: "nightly", id: "dispatch:nightly" }],
    ["cron", { kind: "system", display: "cron", id: "cron" }]
  ])("maps %s", (actor, expected) => {
    expect(approvalActorOf(actor)).toEqual(expected);
  });
  it("lets a given display win", () => {
    expect(approvalActorOf("token", "Ops")).toEqual({ kind: "operator", display: "Ops", id: "token" });
  });
});

describe("parseApprovalDecideRequest", () => {
  it.each([
    { decision: "approve" }, { decision: "deny", reason: "No" }, { decision: "edit", edits: { to: "x" } },
    { decision: "respond", response: "Do it later" }, { decision: "answer", answer: { a: 1 } }, { decision: "continue", reason: "ok" }
  ])("accepts %j", (body) => {
    expect(parseApprovalDecideRequest(body)).toEqual(body);
  });
  it.each([
    null, [], {}, { decision: "reject" }, { decision: "approve", extra: 1 }, { decision: "deny", reason: 5 },
    { decision: "deny", reason: "x".repeat(2_001) }, { decision: "edit", edits: [] }, { decision: "respond", response: 3 },
    { decision: "respond", response: "x".repeat(APPROVAL_RESPONSE_LIMIT + 1) }, { decision: "approve", edits: { a: 1 } },
    { decision: "deny", reason: "r", response: "x" }, { decision: "approve", answer: 1 }
  ])("refuses %j with 400 invalid_request", (body) => {
    expect(refusalOf(() => parseApprovalDecideRequest(body))).toMatchObject({ code: "invalid_request", status: 400 });
  });
  it("does not read inherited fields", () => {
    expect(() => parseApprovalDecideRequest(Object.create({ decision: "approve" }))).toThrow(StudioProtocolError);
  });
});

describe("approvalDecideToResolve", () => {
  const decide = (request: ApprovalDecideRequest, target: StudioInterrupt = toolInterrupt()) => approvalDecideToResolve(request, target);

  it("maps each decision onto the interrupt resolve request", () => {
    expect(decide({ decision: "approve" })).toEqual({ decision: "approve" });
    expect(decide({ decision: "approve", reason: "fine" })).toEqual({ decision: "approve", reason: "fine" });
    expect(decide({ decision: "deny", reason: "No" })).toEqual({ decision: "reject", reason: "No" });
    expect(decide({ decision: "edit", edits: { to: "b@example.test" } })).toEqual({ decision: "approve", edits: { to: "b@example.test", body: "hi" } });
    expect(decide({ decision: "respond", response: "Use drafts" })).toEqual({ decision: "reject", response: "Use drafts", reason: "Responded instead of running" });
    expect(decide({ decision: "respond", response: "Use drafts", reason: "Why" })).toEqual({ decision: "reject", response: "Use drafts", reason: "Why" });
    expect(decide({ decision: "answer", answer: 3 }, interrupt({ kind: "wait", decisions: ["answer"] }))).toEqual({ decision: "answer", answer: 3 });
    expect(decide({ decision: "continue" }, interrupt({ kind: "breakpoint", decisions: ["continue"] }))).toEqual({ decision: "continue" });
  });

  it("refuses a deny without a reason with APPROVAL_REASON_REQUIRED", () => {
    for (const reason of [undefined, "  "]) {
      const error = refusalOf(() => decide(reason === undefined ? { decision: "deny" } : { decision: "deny", reason }));
      expect(error).toMatchObject({ code: "invalid_decision", status: 422, details: { refusal: { code: "APPROVAL_REASON_REQUIRED", kind: "input" } } });
    }
  });

  it("refuses a decision outside allowed with APPROVAL_DECISION_NOT_ALLOWED", () => {
    const error = refusalOf(() => decide({ decision: "edit", edits: { a: 1 } }, interrupt()));
    expect(error).toMatchObject({ code: "invalid_decision", status: 422, details: { refusal: { code: "APPROVAL_DECISION_NOT_ALLOWED" } } });
    expect(refusalOf(() => decide({ decision: "continue" })).details).toMatchObject({ refusal: { code: "APPROVAL_DECISION_NOT_ALLOWED" } });
  });

  it("refuses an edit without edits and a blank respond with 422", () => {
    expect(refusalOf(() => decide({ decision: "edit" }))).toMatchObject({ code: "invalid_decision", status: 422 });
    expect(refusalOf(() => decide({ decision: "edit", edits: {} }))).toMatchObject({ code: "invalid_decision", status: 422 });
    expect(refusalOf(() => decide({ decision: "respond", response: " " }))).toMatchObject({ code: "invalid_decision", status: 422 });
  });
});

describe("sameApprovalDecision", () => {
  const denied = () => toApprovalRecord({ studio: toolInterrupt({ status: "resolved", resolution: resolution({ decision: "reject", reason: "No" }) }) });
  const edited = () => toApprovalRecord({ studio: toolInterrupt({ status: "resolved", resolution: resolution({ edits: { to: "b@example.test", body: "hi" } }) }) });
  it("matches the same decision and payload", () => {
    expect(sameApprovalDecision(denied(), { decision: "deny", reason: "No" })).toBe(true);
    expect(sameApprovalDecision(edited(), { decision: "edit", edits: { to: "b@example.test" } })).toBe(true);
    expect(sameApprovalDecision(edited(), { decision: "edit", edits: { to: "b@example.test", body: "hi" } })).toBe(true);
  });
  it("does not match a different decision, payload or a pending record", () => {
    expect(sameApprovalDecision(denied(), { decision: "approve" })).toBe(false);
    expect(sameApprovalDecision(edited(), { decision: "edit", edits: { to: "c@example.test" } })).toBe(false);
    expect(sameApprovalDecision(toApprovalRecord({ studio: toolInterrupt() }), { decision: "approve" })).toBe(false);
  });
});

describe("approvalRefusalError", () => {
  it.each([
    ["APPROVAL_NOT_ALLOWED", "approval_not_allowed", 403, "policy"], ["APPROVAL_ALREADY_DECIDED", "approval_already_decided", 409, "conflict"],
    ["APPROVAL_REASON_REQUIRED", "invalid_decision", 422, "input"], ["APPROVAL_DECISION_NOT_ALLOWED", "invalid_decision", 422, "input"]
  ] as const)("maps %s", (code, errorCode, status, kind) => {
    const error = approvalRefusalError(code, { approvalId: "int-1" });
    expect(error).toBeInstanceOf(StudioProtocolError);
    expect(error).toMatchObject({ code: errorCode, status, details: { refusal: { code, kind }, approvalId: "int-1" } });
    const refusal = (error.details as { refusal: { cause: string; next: string } }).refusal;
    expect(refusal.cause.length).toBeGreaterThan(0);
    expect(refusal.next.length).toBeGreaterThan(0);
  });
});

describe("approvalEventOf and approvalOutcomeLine", () => {
  it.each([["interrupt.created", "approval.requested"], ["interrupt.resolved", "approval.resolved"], ["interrupt.withdrawn", "approval.withdrawn"]] as const)(
    "maps %s to %s", (kind, expected) => {
      const event = approvalEventOf({ kind, at, interrupt: interrupt() });
      expect(event).toMatchObject({ kind: expected, at, approval: { id: "int-1", schema: APPROVAL_RECORD_SCHEMA } });
    });
  it("words each outcome", () => {
    expect(approvalOutcomeLine("approve", "Ana")).toBe("Approved by Ana");
    expect(approvalOutcomeLine("edit", "Ana")).toBe("Approved by Ana");
    expect(approvalOutcomeLine("deny", "Ana", "Too risky")).toBe("Denied by Ana: Too risky");
    expect(approvalOutcomeLine("deny", "Ana")).toBe("Denied by Ana");
    expect(approvalOutcomeLine("respond", "Ana")).toBe("Answered by Ana");
    expect(approvalOutcomeLine("answer", "Ana")).toBe("Answered by Ana");
    expect(approvalOutcomeLine("continue", "Ana")).toBe("Continued by Ana");
  });
});

describe("interrupt resolve request response field", () => {
  it("accepts a response string and refuses a non-string", () => {
    expect(parseStudioInterruptResolveRequest({ decision: "reject", reason: "r", response: "Words" })).toEqual({ decision: "reject", reason: "r", response: "Words" });
    expect(refusalOf(() => parseStudioInterruptResolveRequest({ decision: "reject", response: 1 }))).toMatchObject({ code: "invalid_request", status: 400 });
  });
});

describe("approvals client", () => {
  function fakeClient(answer: (url: string) => Response) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const client = new StudioClient({ baseUrl: "http://studio.invalid/", token: "synthetic-token", fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return answer(String(url));
    } });
    return { client, calls };
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("lists with only the filters given, reads one, and decides with timing and replay options", async () => {
    const { client, calls } = fakeClient((url) => url.endsWith("/decide") ? json({ approval: { id: "a b" }, duplicate: true }, 202)
      : url.includes("?") || url.endsWith("/approvals") ? json({ approvals: [], pending: 0 }) : json({ id: "a b" }));
    await client.listApprovals({ status: "all", runId: "run 1", kind: "tool", limit: 5, cursor: "c" });
    await listApprovals(client);
    await client.getApproval("a b");
    await getApproval(client, "a b");
    const decided = await client.decideApproval("a b", { decision: "deny", reason: "No" }, { background: true, idempotencyKey: "k-1" });
    await decideApproval(client, "a b", { decision: "approve" });
    expect(decided).toEqual({ approval: { id: "a b" }, duplicate: true });
    expect(calls.map(({ url, init }) => `${init?.method} ${url}`)).toEqual([
      "GET http://studio.invalid/studio/v1/approvals?status=all&runId=run+1&kind=tool&limit=5&cursor=c",
      "GET http://studio.invalid/studio/v1/approvals",
      "GET http://studio.invalid/studio/v1/approvals/a%20b", "GET http://studio.invalid/studio/v1/approvals/a%20b",
      "POST http://studio.invalid/studio/v1/approvals/a%20b/decide", "POST http://studio.invalid/studio/v1/approvals/a%20b/decide"
    ]);
    const headers = new Headers(calls[4]?.init?.headers);
    expect(headers.get("prefer")).toBe("respond-async");
    expect(headers.get("idempotency-key")).toBe("k-1");
    expect(headers.get("authorization")).toBe("Bearer synthetic-token");
    expect(JSON.parse(String(calls[4]?.init?.body))).toEqual({ decision: "deny", reason: "No" });
    expect(new Headers(calls[5]?.init?.headers).get("prefer")).toBeNull();
  });

  it("does not send an inherited filter", async () => {
    const { client, calls } = fakeClient(() => json({ approvals: [], pending: 0 }));
    await client.listApprovals(Object.create({ status: "all" }) as object);
    expect(calls[0]?.url).toBe("http://studio.invalid/studio/v1/approvals");
  });

  it("surfaces a refusal's code and details", async () => {
    const { client } = fakeClient(() => json(approvalRefusalError("APPROVAL_ALREADY_DECIDED").toJSON(), 409));
    const error = await client.decideApproval("x", { decision: "approve" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioClientError);
    expect(error).toMatchObject({ status: 409, code: "approval_already_decided", details: { refusal: { code: "APPROVAL_ALREADY_DECIDED", kind: "conflict" } } });
  });

  it("opens the approvals stream as an open stream", () => {
    const { client } = fakeClient(() => json({}));
    const opened: Array<[string, boolean | undefined]> = [];
    client.openStream = ((path: string, _handlers: unknown, open?: boolean) => { opened.push([path, open]); return {}; }) as never;
    streamApprovals(client, {} as never);
    expect(opened).toEqual([["/studio/v1/approvals/stream", true]]);
  });
});

// ---- r3 hardening ----

describe("r3: subjectSha256 and approvalSubjectForHash", () => {
  const sha = "a".repeat(64);

  it("approvalSubjectForHash keeps only tool, arguments, argv, destination and script, when present", () => {
    expect(r3.approvalSubjectForHash({ tool: "send_email", callId: "call-1", arguments: { to: "a" }, nodeId: "agent", label: "x" }))
      .toEqual({ tool: "send_email", arguments: { to: "a" } });
    expect(r3.approvalSubjectForHash({ argv: ["rm", "-rf"], destination: "a.txt", script: { sha256: sha, bytes: 1, lines: 1 } }))
      .toEqual({ argv: ["rm", "-rf"], destination: "a.txt", script: { sha256: sha, bytes: 1, lines: 1 } });
    expect(r3.approvalSubjectForHash({ nodeId: "gate" })).toEqual({});
  });

  it("approvalSubjectForHash reads a record's subject, and does not read inherited keys", () => {
    const record = toApprovalRecord({ studio: toolInterrupt() });
    expect(r3.approvalSubjectForHash(record)).toEqual({ tool: "send_email", arguments: { to: "a@example.test", body: "hi" } });
    expect(r3.approvalSubjectForHash(Object.create({ tool: "x" }) as object)).toEqual({});
  });

  it("toApprovalRecord sets subjectSha256 from the option, and only a 64-hex value", () => {
    expect(toApprovalRecord({ studio: toolInterrupt() }, { subjectSha256: sha }).subjectSha256).toBe(sha);
    expect(Object.hasOwn(toApprovalRecord({ studio: toolInterrupt() }), "subjectSha256")).toBe(false);
    expect(Object.hasOwn(toApprovalRecord({ studio: toolInterrupt() }, { subjectSha256: "XYZ" }), "subjectSha256")).toBe(false);
  });

  it("the parser accepts subjectSha256 as 64 lowercase hex and refuses anything else with 400", () => {
    expect(parseApprovalDecideRequest({ decision: "approve", subjectSha256: sha })).toEqual({ decision: "approve", subjectSha256: sha });
    for (const bad of ["A".repeat(64), "a".repeat(63), 5, null]) {
      expect(refusalOf(() => parseApprovalDecideRequest({ decision: "approve", subjectSha256: bad })))
        .toMatchObject({ code: "invalid_request", status: 400, details: { field: "subjectSha256" } });
    }
  });

  it("the parser accepts and drops actor, actorDisplay and decidedBy", () => {
    const parsed = parseApprovalDecideRequest({ decision: "approve", actor: { display: "CEO" }, actorDisplay: "CEO", decidedBy: "ceo" });
    expect(parsed).toEqual({ decision: "approve" });
  });
});

describe("r3: refusal codes", () => {
  it.each([
    ["APPROVAL_SUBJECT_CHANGED", 409, "approval_subject_changed", "conflict"],
    ["APPROVAL_EXPIRED", 409, "approval_expired", "conflict"],
    ["APPROVAL_EDIT_NOT_ALLOWED", 422, "invalid_decision", "input"]
  ] as const)("%s answers %i %s", (code, status, error, kind) => {
    const refusal = approvalRefusalError(code);
    expect(refusal).toMatchObject({ status, code: error, details: { refusal: { code, kind } } });
    expect(refusal.toJSON().error.code).toBe(error);
  });
});

describe("r3: approvalPlainText", () => {
  it("drops C0/C1 controls except newline, collapses spaces, trims", () => {
    expect(r3.approvalPlainText("  a\u0000b\u001b[31m  c\u0085d\r\n\te \u007f ", 100)).toBe("ab[31m cd\ne");
    expect(r3.approvalPlainText("one\n\n\n\ntwo", 100)).toBe("one\n\ntwo");
  });

  it("drops bidi override controls", () => {
    expect(r3.approvalPlainText("a\u202Eb\u2066c", 100)).toBe("abc");
  });

  it("bounds to limit characters with an ellipsis, without splitting a surrogate pair", () => {
    const bounded = r3.approvalPlainText("x".repeat(50), 10);
    expect(bounded).toBe(`${"x".repeat(9)}…`);
    expect(Array.from(r3.approvalPlainText("😀".repeat(20), 5))).toHaveLength(5);
    expect(r3.approvalPlainText("short", 10)).toBe("short");
  });

  it("toApprovalRecord scrubs title, detail, resolution reason and response", () => {
    const record = toApprovalRecord({ studio: interrupt({
      label: "Ship\u0007 it\u001b", reason: `Why\u0000 ${"r".repeat(3_000)}`, status: "resolved",
      resolution: resolution({ decision: "reject", reason: "no\u0000pe  ok" })
    }) });
    expect(record.title).toBe("Approve Ship it");
    expect(record.detail?.length).toBe(2_000);
    expect(record.detail?.startsWith("Why rrr")).toBe(true);
    expect(record.resolution?.reason).toBe("nope ok");
    const responded = toApprovalRecord({ studio: toolInterrupt({ status: "resolved",
      resolution: resolution({ decision: "reject", reason: "r", response: "use\u0000 drafts  " }) }) });
    expect(responded.resolution?.response).toBe("use drafts");
    expect(sameApprovalDecision(responded, { decision: "respond", response: "use\u0000 drafts  " })).toBe(true);
  });
});

describe("r3: edit rules", () => {
  const decide = (request: ApprovalDecideRequest, target: StudioInterrupt = toolInterrupt()) => approvalDecideToResolve(request, target);
  const editRefusal = (edits: Record<string, unknown>, target?: StudioInterrupt) =>
    refusalOf(() => decide({ decision: "edit", edits } as ApprovalDecideRequest, target));

  it("allows a key in the call's arguments or in the tool's inputSchema properties", () => {
    expect(decide({ decision: "edit", edits: { body: "bye" } })).toEqual({ decision: "approve", edits: { to: "a@example.test", body: "bye" } });
    const schema = toolInterrupt({ tool: { toolName: "send_email", callId: "call-1", tag: "writes", risk: null,
      inputSchema: { type: "object", properties: { to: {}, body: {}, cc: {} } } } });
    expect(decide({ decision: "edit", edits: { cc: "c@example.test" } }, schema)).toMatchObject({ decision: "approve", edits: { cc: "c@example.test" } });
  });

  it("refuses a key outside the arguments with APPROVAL_EDIT_NOT_ALLOWED", () => {
    expect(editRefusal({ bcc: "x" })).toMatchObject({ status: 422, code: "invalid_decision",
      details: { refusal: { code: "APPROVAL_EDIT_NOT_ALLOWED", kind: "input" }, key: "bcc" } });
  });

  it.each(["tool", "toolName", "callId", "destination", "argv", "script"])("refuses a top-level %s even when the arguments have it", (key) => {
    const target = toolInterrupt({ input: { to: "a", [key]: "v" } });
    expect(editRefusal({ [key]: "w" }, target).details).toMatchObject({ refusal: { code: "APPROVAL_EDIT_NOT_ALLOWED" }, key });
  });

  it("refuses a withheld-label placeholder value, at any depth", () => {
    expect(editRefusal({ to: APPROVAL_WITHHELD_LABEL }).details).toMatchObject({ refusal: { code: "APPROVAL_EDIT_NOT_ALLOWED" }, key: "to" });
    expect(editRefusal({ body: { nested: [APPROVAL_WITHHELD_LABEL] } }).details).toMatchObject({ refusal: { code: "APPROVAL_EDIT_NOT_ALLOWED" } });
  });

  it("refuses every key when the arguments are not an object and no schema names properties", () => {
    expect(editRefusal({ to: "x" }, toolInterrupt({ input: "raw" })).details).toMatchObject({ refusal: { code: "APPROVAL_EDIT_NOT_ALLOWED" } });
  });
});
