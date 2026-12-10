import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createOrchestrationScriptRemoteApprovals, raceOrchestrationScriptApproval, scriptApprovalSubject, scriptApprovalTtlMs,
  SCRIPT_APPROVAL_DEFAULT_TTL_MS, SCRIPT_APPROVAL_TEXT_LIMIT, type RemoteScriptApproval
} from "./orchestration-script-remote-approval.js";

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const TOKEN = "fixture-token-0123456789abcdef";
const SCRIPT = "// plan\nrun();";
const ENV = { OMEGA_RUNS_SERVER: "http://127.0.0.1:9", OMEGA_RUNS_TOKEN_FILE: "/tmp/token" };

interface Rec {
  id: string; nonce: string; sha: string; ttlMs: number; subject: Record<string, unknown>; status: "pending" | "resolved" | "withdrawn";
  resolution?: Record<string, unknown>; withdrawn?: string;
}
/** A fake of the four chat routes (spec section 2) over the fetch signature. */
function fakeServer() {
  const records = new Map<string, Rec>();
  const calls: { path: string; body: Record<string, unknown>; authorization: string | null }[] = [];
  const listeners = new Set<() => void>();
  let counter = 0;
  const changed = (): void => { for (const listener of [...listeners]) listener(); };
  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const answerOf = (record: Rec) => ({
    approvalId: record.id, sessionNonce: record.nonce, subjectSha256: record.sha, status: record.status,
    ...(record.resolution !== undefined ? { resolution: record.resolution } : {}),
    ...(record.withdrawn !== undefined ? { withdrawn: { reason: record.withdrawn } } : {})
  });
  const state = { failWaits: false, failAll: false, rejectRegister: false, wrongAnswerSha: false };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (state.failAll) throw new TypeError("network down");
    const url = new URL(String(input));
    const prefix = "/studio/v1/script-approvals";
    expect(url.pathname.startsWith(prefix)).toBe(true);
    const rest = url.pathname.slice(prefix.length);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    calls.push({ path: rest === "" ? "register" : rest, body, authorization: headers.get("authorization") });
    if (rest === "") {
      if (state.rejectRegister) return json(400, { error: { code: "bad" } });
      counter += 1;
      const id = `osa-${String(counter).padStart(16, "a")}`;
      records.set(id, { id, nonce: String(body.sessionNonce), sha: String(body.subjectSha256), ttlMs: Number(body.ttlMs), subject: body.subject as Record<string, unknown>, status: "pending" });
      return json(201, { approval: { id, status: "pending" } });
    }
    const [, id, action] = rest.split("/");
    const record = records.get(id!);
    if (record === undefined || record.nonce !== body.sessionNonce) return json(404, { error: { code: "approval_not_found" } });
    if (body.subjectSha256 !== undefined && body.subjectSha256 !== record.sha) return json(409, { error: { code: "APPROVAL_SUBJECT_CHANGED" } });
    if (action === "wait") {
      if (state.failWaits) throw new TypeError("network down");
      const waitMs = Number(body.waitMs);
      if (record.status === "pending" && waitMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const done = (): void => { listeners.delete(done); resolve(); };
          listeners.add(done);
          init?.signal?.addEventListener("abort", () => { listeners.delete(done); reject(new DOMException("aborted", "AbortError")); }, { once: true });
        });
      }
      const answer = answerOf(record);
      return json(200, state.wrongAnswerSha ? { ...answer, subjectSha256: "f".repeat(64) } : answer);
    }
    if (action === "decide") {
      if (record.status === "withdrawn") return json(409, { error: { code: "APPROVAL_ALREADY_DECIDED" } });
      if (record.status === "resolved") {
        return record.resolution!.decision === body.decision ? json(200, { approval: { id, resolution: record.resolution }, duplicate: true }) : json(409, { error: { code: "APPROVAL_ALREADY_DECIDED" } });
      }
      record.status = "resolved";
      record.resolution = { decision: body.decision, ...(body.reason !== undefined ? { reason: body.reason } : {}), actor: { kind: "user", display: "Terminal User", id: "u1" }, surface: "terminal" };
      changed();
      return json(200, { approval: { id, resolution: record.resolution } });
    }
    if (action === "withdraw") {
      if (record.status === "pending") { record.status = "withdrawn"; record.withdrawn = String(body.reason); changed(); }
      return json(200, { approval: { id, status: record.status } });
    }
    return json(404, {});
  };
  /** The Console's decide (the server's own route, not one of the chat routes). */
  const consoleDecide = (id: string, decision: "approve" | "deny", reason?: string, display = "Ada Lovelace"): void => {
    const record = records.get(id)!;
    if (record.status !== "pending") return;
    record.status = "resolved";
    record.resolution = { decision, ...(reason !== undefined ? { reason } : {}), actor: { kind: "user", display, id: "u2" }, surface: "console" };
    changed();
  };
  return { fetch, records, calls, consoleDecide, state };
}

function make(server: ReturnType<typeof fakeServer>, env: Record<string, string | undefined> = ENV) {
  const notices: string[] = [];
  const approvals = createOrchestrationScriptRemoteApprovals({
    env, fetch: server.fetch, notice: (line) => notices.push(line), readFile: () => `${TOKEN}\n`,
    randomBytes: (size) => new Uint8Array(size).fill(7)
  });
  return { approvals, notices };
}

/** A terminal card that stays open until its signal aborts, or answers when `answer` is called. */
function card() {
  let resolve!: (value: { approved: boolean; cause?: "denied" | "interrupted" | "timed_out" | "no_interactive_channel" }) => void;
  let aborted = false;
  const pending = new Promise<{ approved: boolean; cause?: "denied" | "interrupted" | "timed_out" | "no_interactive_channel" }>((r) => { resolve = r; });
  return {
    terminal: (signal: AbortSignal) => {
      signal.addEventListener("abort", () => { aborted = true; resolve({ approved: false, cause: "interrupted" }); }, { once: true });
      return pending;
    },
    answer: (approved: boolean, cause?: "denied") => resolve({ approved, ...(cause !== undefined ? { cause } : {}) }),
    get aborted() { return aborted; }
  };
}
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function registered(server: ReturnType<typeof fakeServer>, script = SCRIPT): Promise<RemoteScriptApproval> {
  const { approvals } = make(server);
  const approval = await approvals!.register({ sessionId: "chat-1", script });
  expect(approval).toBeDefined();
  return approval!;
}

describe("script approval helpers", () => {
  it("scriptApprovalTtlMs reads a positive integer and otherwise the default", () => {
    expect(scriptApprovalTtlMs({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "30000" })).toBe(30000);
    for (const bad of [undefined, "", "0", "-5", "abc", "1.5"]) expect(scriptApprovalTtlMs({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: bad })).toBe(SCRIPT_APPROVAL_DEFAULT_TTL_MS);
  });

  it("the subject carries the card's head line, counts and the text", () => {
    expect(scriptApprovalSubject(SCRIPT, "plan.js")).toEqual({ label: "Orchestration script · 14 bytes · 2 lines", bytes: 14, lines: 2, text: SCRIPT, name: "plan.js" });
    expect(scriptApprovalSubject("run();").label).toBe("Orchestration script · 6 bytes · 1 line");
  });

  it("a script over the limit withholds its text as too_large", () => {
    const big = "x".repeat(SCRIPT_APPROVAL_TEXT_LIMIT + 1);
    const subject = scriptApprovalSubject(big);
    expect(subject.textWithheld).toBe("too_large");
    expect(subject).not.toHaveProperty("text");
  });

  it("a script whose masked form differs withholds its text as unmaskable", () => {
    const subject = scriptApprovalSubject("const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF';");
    expect(subject.textWithheld).toBe("unmaskable");
    expect(subject).not.toHaveProperty("text");
    expect(JSON.stringify(subject)).not.toContain("sk-ant");
  });
});

describe("createOrchestrationScriptRemoteApprovals", () => {
  it("is null without the pair or with an invalid server", () => {
    const server = fakeServer();
    expect(make(server, {}).approvals).toBeNull();
    expect(make(server, { OMEGA_RUNS_SERVER: "http://127.0.0.1:9" }).approvals).toBeNull();
    expect(make(server, { OMEGA_RUNS_TOKEN_FILE: "/tmp/t" }).approvals).toBeNull();
    expect(make(server, { OMEGA_RUNS_SERVER: "http://example.com", OMEGA_RUNS_TOKEN_FILE: "/tmp/t" }).approvals).toBeNull();
  });

  it("register sends the session, a nonce, the sha, the ttl and the subject with the bearer token only", async () => {
    const server = fakeServer();
    const { approvals } = make(server, { ...ENV, OMEGA_TUI_APPROVAL_TIMEOUT_MS: "45000", SECRET_VALUE: "do-not-send" });
    const approval = await approvals!.register({ sessionId: "chat-1", script: SCRIPT, name: "plan.js" });
    expect(approval?.id).toMatch(/^osa-/);
    expect(approval?.ttlMs).toBe(45000);
    expect(approval?.subjectSha256).toBe(sha(SCRIPT));
    const call = server.calls[0]!;
    expect(call.path).toBe("register");
    expect(call.authorization).toBe(`Bearer ${TOKEN}`);
    expect(call.body).toEqual({
      sessionId: "chat-1", sessionNonce: Buffer.alloc(32, 7).toString("base64url"), subjectSha256: sha(SCRIPT), ttlMs: 45000,
      subject: { label: "Orchestration script · 14 bytes · 2 lines", bytes: 14, lines: 2, text: SCRIPT, name: "plan.js" }
    });
    expect(JSON.stringify(call.body)).not.toContain(TOKEN);
    expect(JSON.stringify(call.body)).not.toContain("do-not-send");
  });

  it("a refused registration returns undefined and tells once", async () => {
    const server = fakeServer();
    server.state.rejectRegister = true;
    const { approvals, notices } = make(server);
    expect(await approvals!.register({ sessionId: "chat-1", script: SCRIPT })).toBeUndefined();
    expect(await approvals!.register({ sessionId: "chat-1", script: SCRIPT })).toBeUndefined();
    expect(notices).toHaveLength(1);
  });

  it("an unreachable server returns undefined", async () => {
    const server = fakeServer();
    server.state.failAll = true;
    const { approvals } = make(server);
    expect(await approvals!.register({ sessionId: "chat-1", script: SCRIPT })).toBeUndefined();
  });

  it("close withdraws every pending approval with chat_ended and leaves decided ones", async () => {
    const server = fakeServer();
    const { approvals } = make(server);
    const one = await approvals!.register({ sessionId: "chat-1", script: SCRIPT });
    const two = await approvals!.register({ sessionId: "chat-1", script: "run2();" });
    server.consoleDecide(two!.id, "approve");
    await two!.waitForDecision(sha("run2();"), new AbortController().signal);
    await approvals!.close();
    expect(server.records.get(one!.id)).toMatchObject({ status: "withdrawn", withdrawn: "chat_ended" });
    expect(server.records.get(two!.id)!.status).toBe("resolved");
  });
});

describe("waitForDecision binding (rule 9)", () => {
  it("returns the Console decision when it names the id, nonce and sha", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const waiting = approval.waitForDecision(sha(SCRIPT), new AbortController().signal);
    server.consoleDecide(approval.id, "approve");
    expect(await waiting).toMatchObject({ approvalId: approval.id, decision: "approve", surface: "console", display: "Ada Lovelace", subjectSha256: sha(SCRIPT) });
  });

  it("ignores an answer that names another sha and keeps waiting until aborted", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const abort = new AbortController();
    let settled = false;
    const waiting = approval.waitForDecision(sha(SCRIPT), abort.signal).then((value) => { settled = true; return value; });
    server.state.wrongAnswerSha = true;
    server.consoleDecide(approval.id, "approve");
    await tick(100);
    expect(settled).toBe(false);
    abort.abort();
    expect(await waiting).toBeUndefined();
  });

  it("ignores a decision for other bytes than the ones about to run", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const abort = new AbortController();
    let settled = false;
    const waiting = approval.waitForDecision(sha("different script"), abort.signal).then((value) => { settled = true; return value; });
    server.consoleDecide(approval.id, "approve");
    await tick(100);
    expect(settled).toBe(false);
    abort.abort();
    await waiting;
  });

  it("resolves undefined when withdrawn", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const waiting = approval.waitForDecision(sha(SCRIPT), new AbortController().signal);
    await approval.withdraw("cancelled");
    expect(await waiting).toBeUndefined();
  });

  it("resolves undefined after two failed requests in a row", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    server.state.failWaits = true;
    expect(await approval.waitForDecision(sha(SCRIPT), new AbortController().signal)).toBeUndefined();
    expect(server.calls.filter((call) => call.path.endsWith("/wait"))).toHaveLength(2);
  });
});

describe("raceOrchestrationScriptApproval", () => {
  const race = (approval: RemoteScriptApproval, terminal: ReturnType<typeof card>, extra: { script?: () => string; setTimer?: (fn: () => void, ms: number) => { cancel(): void } } = {}) => {
    const lines: string[] = [];
    const done = raceOrchestrationScriptApproval({
      approval, currentScript: extra.script ?? (() => SCRIPT), terminal: terminal.terminal, write: (line) => lines.push(line),
      ...(extra.setTimer !== undefined ? { setTimer: extra.setTimer } : {})
    });
    return { done, lines };
  };

  it("server first: approve aborts the card and writes the Console line", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const terminal = card();
    const { done, lines } = race(approval, terminal);
    await tick();
    server.consoleDecide(approval.id, "approve");
    expect(await done).toEqual({ approved: true, surface: "console", display: "Ada Lovelace" });
    expect(terminal.aborted).toBe(true);
    expect(lines).toEqual(["Decided in Console by Ada Lovelace"]);
  });

  it("server first: deny carries the reason", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const terminal = card();
    const { done, lines } = race(approval, terminal);
    await tick();
    server.consoleDecide(approval.id, "deny", "too risky");
    expect(await done).toMatchObject({ approved: false, surface: "console", display: "Ada Lovelace", reason: "too risky", cause: "denied" });
    expect(lines).toEqual(["Decided in Console by Ada Lovelace: denied: too risky"]);
  });

  it("terminal first: the approve goes through the server and records the terminal surface", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const terminal = card();
    const { done, lines } = race(approval, terminal);
    await tick();
    terminal.answer(true);
    const outcome = await done;
    expect(outcome).toMatchObject({ approved: true, surface: "terminal" });
    expect(server.records.get(approval.id)!.resolution).toMatchObject({ decision: "approve", surface: "terminal" });
    expect(lines).toEqual([]);
  });

  it("terminal first: a deny sends the reason Denied in the terminal", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const terminal = card();
    const { done } = race(approval, terminal);
    await tick();
    terminal.answer(false, "denied");
    expect(await done).toMatchObject({ approved: false, surface: "terminal", reason: "Denied in the terminal", cause: "denied" });
    expect(server.records.get(approval.id)!.resolution).toMatchObject({ decision: "deny", reason: "Denied in the terminal" });
  });

  it("terminal answers but the Console won the compare-and-set: the Console decision is used", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    // The Console decided between the terminal's answer and its decide request: hide it from the wait loop.
    const terminal = card();
    const wait = approval.waitForDecision;
    const hidden: RemoteScriptApproval = { ...approval, waitForDecision: (expected, signal) => wait(expected, signal).then(() => new Promise<never>(() => undefined)) };
    const { done, lines } = race(hidden, terminal);
    await tick();
    server.consoleDecide(approval.id, "deny", "no", "Grace");
    terminal.answer(true);
    expect(await done).toMatchObject({ approved: false, surface: "console", display: "Grace", reason: "no" });
    expect(lines).toEqual(["Decided in Console by Grace: denied: no"]);
  });

  it("a dropped connection withdraws with disconnected and the terminal decides locally", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    server.state.failWaits = true;
    const terminal = card();
    const { done } = race(approval, terminal);
    await tick(50);
    expect(server.records.get(approval.id)).toMatchObject({ status: "withdrawn", withdrawn: "disconnected" });
    terminal.answer(true);
    expect(await done).toEqual({ approved: true, surface: "terminal" });
    // A later Console decide finds the record withdrawn and final.
    server.consoleDecide(approval.id, "approve");
    expect(server.records.get(approval.id)!.status).toBe("withdrawn");
    expect(server.calls.filter((call) => call.path.endsWith("/decide"))).toHaveLength(0);
  });

  it("a server that stops answering the decide lets the terminal answer stand and withdraws", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const terminal = card();
    const { done } = race(approval, terminal);
    await tick();
    server.state.failAll = true;
    terminal.answer(true);
    expect(await done).toEqual({ approved: true, surface: "terminal" });
  });

  it("the ttl closes the card, withdraws and answers timed_out", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const terminal = card();
    let fire!: () => void;
    const { done } = race(approval, terminal, { setTimer: (fn) => { fire = fn; return { cancel: () => undefined }; } });
    await tick();
    fire();
    expect(await done).toEqual({ approved: false, surface: "terminal", cause: "timed_out" });
    expect(terminal.aborted).toBe(true);
    expect(server.records.get(approval.id)!.status).toBe("withdrawn");
  });

  it("an interrupted card withdraws and is not an approval", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const lines: string[] = [];
    const outcome = await raceOrchestrationScriptApproval({
      approval, currentScript: () => SCRIPT, terminal: async () => ({ approved: false, cause: "interrupted" }), write: (line) => lines.push(line)
    });
    expect(outcome).toEqual({ approved: false, surface: "terminal", cause: "interrupted" });
    expect(server.records.get(approval.id)).toMatchObject({ status: "withdrawn", withdrawn: "cancelled" });
  });

  it("a script that changed after the Console approved it is refused", async () => {
    const server = fakeServer();
    const approval = await registered(server);
    const terminal = card();
    let current = SCRIPT;
    const { done } = race(approval, terminal, { script: () => current });
    await tick();
    current = "other();";
    server.consoleDecide(approval.id, "approve");
    expect(await done).toMatchObject({ approved: false, reason: "script changed after the approval" });
  });
});
