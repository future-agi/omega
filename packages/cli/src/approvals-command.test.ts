import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

// Loaded per test, so a missing command fails each test by its own name.
async function approvalsCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./approvals-command.js");
  return module.approvalsCommand(args, io);
}

const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "approvals-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
// Wire fixtures follow packages/studio-protocol/src/approvals.ts (ApprovalRecordV1, ApprovalList, ApprovalDecided,
// ApprovalRefusal) and the approvals routes on serve (GET /studio/v1/approvals, GET and POST .../{interruptId}[/decide]).
const record = (id: string, extra: Record<string, unknown> = {}) => ({
  schema: "omega.approval/v1", id, runId: "run-1", threadId: "thread-a", kind: "tool", source: "studio", title: "Run send_email",
  detail: "The agent wants to email the customer. Deny returns a declined result to the model and the run goes on.", risk: "high",
  subject: { tool: "send_email", callId: "call-1", arguments: { to: "ada@example.com", subject: "Refund" }, nodeId: "agent", label: "Support agent" },
  allowed: ["approve", "deny", "edit", "respond"], onDeny: "continue", whoMayDecide: { roles: ["runs:update"] }, status: "pending",
  times: { requestedAt: "2026-11-29T10:00:00.000Z" }, links: { run: "/studio/v1/runs/run-1", chat: "/studio/v1/threads/thread-a" }, ...extra
});
const STEP = record("int-2", {
  kind: "interrupt", runId: "run-2", threadId: undefined, title: "Approve refund", detail: "Refund over the limit needs a person.", risk: undefined,
  subject: { nodeId: "approve", label: "Approve refund" }, allowed: ["approve", "deny"], onDeny: "stop_run",
  whoMayDecide: { roles: ["runs:update"], approvers: ["ada", "grace"], channel: "slack" },
  times: { requestedAt: "2026-11-29T10:01:00.000Z", expiresAt: "2026-11-30T10:01:00.000Z" }, links: { run: "/studio/v1/runs/run-2" }
});
const WAIT = record("int-3", {
  kind: "interrupt", title: "Answer Which plan", detail: "Which plan should the customer move to?", risk: undefined,
  subject: { nodeId: "ask" }, allowed: ["answer"], onDeny: undefined
});
const decided = (id: string, decision: string, extra: Record<string, unknown> = {}) => record(id, {
  status: "resolved", times: { requestedAt: "2026-11-29T10:00:00.000Z", decidedAt: "2026-11-29T10:05:00.000Z" },
  resolution: { decision, actor: { kind: "user", display: "local user", id: "local" }, receiptId: "rcpt-1", ...extra }
});
const LIST = { approvals: [record("int-1"), STEP, WAIT], pending: 3 };
const decideAnswer = (decision: string, extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
  ({ approval: decided("int-1", decision, extra), receiptId: "rcpt-1", ...top });
const refusalBody = (status: number, code: string, refusal: string, kind: string, cause: string, next: string) =>
  ({ status, body: { error: { code, message: cause, details: { refusal: { code: refusal, kind, cause, next } } } } });

// decide reads the record with one GET before its one POST; `post` is the answer to the POST only.
const afterRead = (post: Reply) => (method: string): Reply => method === "POST" ? post : {};
const posts = (seen: readonly { method: string }[]) => seen.filter((request) => request.method === "POST");

interface Reply { status?: number; body?: unknown; raw?: string; location?: string }
interface Seen { method: string; url: string; authorization: string | undefined; prefer: string | undefined; idempotency: string | undefined; body: string }

async function fixture(reply: Reply | ((method: string, path: string) => Reply) = {}) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_APPROVALS_SERVER", undefined); vi.stubEnv("OMEGA_APPROVALS_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await writeFile(flagFile, flagToken, { mode: 0o644 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
      const header = (name: string) => Object.hasOwn(req.headers, name) ? ownField(req.headers, name) as string : undefined;
      seen.push({ method, url, authorization: header("authorization"), prefer: header("prefer"), idempotency: header("idempotency-key"),
        body: Buffer.concat(chunks).toString("utf8") });
      const path = new URL(url, "http://localhost").pathname;
      const chosen = typeof reply === "function" ? reply(method, path) : reply;
      const fallback = method === "POST" ? decideAnswer("approve") : path.endsWith("/approvals") ? LIST : record("int-1");
      const location = Object.hasOwn(chosen, "location") ? chosen.location : undefined;
      res.writeHead(chosen.status ?? 200, { "content-type": "application/json", ...(location ? { location } : {}) });
      res.end(chosen.raw ?? JSON.stringify(Object.hasOwn(chosen, "body") ? chosen.body : fallback));
    });
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requester = captureProfileRequester();
  const profile = (connection: { studioServer?: string; tokenFile?: string } = { studioServer: url, tokenFile }) =>
    setProfileConnection(process.env, "active", connection, requester);
  profile();
  const fetcher = vi.spyOn(globalThis, "fetch");
  const run = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await approvalsCommand(args, { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } });
    if (code !== 0) expect(stdout, "a failure leaves stdout empty").toBe("");
    return { code, stdout, stderr };
  };
  const ids = (stdout: string) => (JSON.parse(stdout) as { approvals: { id: string }[] }).approvals.map((item) => item.id);
  return { dir, url, tokenFile, envFile, flagFile, seen, run, profile, fetcher, ids };
}

describe("omega approvals: the connection is a matched pair, flags then environment then the active profile", () => {
  type Half = "none" | "pair" | "server" | "file";
  const halves: Half[] = ["none", "pair", "server", "file"];
  const cases = halves.flatMap((flags) => halves.map((environment) => [flags, environment] as const));
  it.each(cases)("flags %s, environment %s", async (flags, environment) => {
    const f = await fixture();
    const args = ["list", "--json"];
    if (flags === "pair" || flags === "server") args.push("--server", f.url);
    if (flags === "pair" || flags === "file") args.push("--token-file", f.flagFile);
    if (environment === "pair" || environment === "server") vi.stubEnv("OMEGA_APPROVALS_SERVER", f.url);
    if (environment === "pair" || environment === "file") vi.stubEnv("OMEGA_APPROVALS_TOKEN_FILE", f.envFile);
    const result = await f.run(...args);
    const tier = flags !== "none" ? flags : environment !== "none" ? environment : "profile";
    if (tier === "server" || tier === "file") {
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/matched pairs/);
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
      return;
    }
    expect(result.code, result.stderr).toBe(0);
    expect(f.ids(result.stdout)).toEqual(["int-1", "int-2", "int-3"]);
    const token = flags === "pair" ? flagToken : environment === "pair" ? envToken : profileToken;
    expect(f.seen.map((request) => request.authorization)).toEqual([`Bearer ${token}`]);
  });

  it("refuses a profile with only one half, and no connection at all, before any request", async () => {
    const f = await fixture();
    f.profile({ studioServer: f.url });
    expect((await f.run("list")).code).toBe(2);
    f.profile({ tokenFile: f.tokenFile });
    expect((await f.run("get", "int-1")).code).toBe(2);
    f.profile({});
    const none = await f.run("decide", "int-1", "--approve");
    expect(none.code).toBe(2); expect(none.stderr).toMatch(/OMEGA_APPROVALS_SERVER and OMEGA_APPROVALS_TOKEN_FILE/);
    expect(f.seen).toEqual([]);
  });

  it("refuses plain HTTP off loopback and a short token, before any request", async () => {
    const f = await fixture();
    for (const server of ["http://example.invalid", "http:///127.0.0.1"]) {
      const result = await f.run("decide", "int-1", "--approve", "--server", server, "--token-file", f.flagFile);
      expect(result.code, server).toBe(2); expect(result.stderr, server).toMatch(/server/i);
    }
    const short = join(f.dir, "short"); await writeFile(short, "too-short");
    expect((await f.run("list", "--server", f.url, "--token-file", short)).code).toBe(2);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("omega approvals list", () => {
  it("sends one GET /studio/v1/approvals under a server path, with no query by default", async () => {
    const f = await fixture();
    expect((await f.run("list", "--server", `${f.url}/studio/v1/`, "--token-file", f.flagFile)).code).toBe(0);
    expect(f.seen.map(({ method, url }) => ({ method, url }))).toEqual([{ method: "GET", url: "/studio/v1/approvals" }]);
  });

  it("sends --status, --run, --thread, --kind, --limit and --cursor as the server's query", async () => {
    const f = await fixture();
    const result = await f.run("list", "--status", "all", "--run", "run-1", "--thread", "thread a/1", "--kind", "tool", "--limit", "25", "--cursor", "c-2");
    expect(result.code, result.stderr).toBe(0);
    const query = new URL(f.seen[0]!.url, "http://localhost").searchParams;
    expect(Object.fromEntries(query)).toEqual({ status: "all", runId: "run-1", threadId: "thread a/1", kind: "tool", limit: "25", cursor: "c-2" });
    for (const status of ["pending", "resolved", "withdrawn", "expired"]) {
      expect((await f.run("list", "--status", status)).code, status).toBe(0);
      expect(new URL(f.seen.at(-1)!.url, "http://localhost").searchParams.get("status")).toBe(status);
    }
    for (const kind of ["interrupt", "orchestration-script", "studio-decision"]) {
      expect((await f.run("list", "--kind", kind)).code, kind).toBe(0);
    }
    expect(f.seen).toHaveLength(8);
  });

  it("prints a table of id, run, kind, status, risk, title and requested time, the pending count and the next cursor", async () => {
    const f = await fixture({ body: { ...LIST, next: "cursor-2" } });
    const result = await f.run("list");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe([
      "ID  RUN  KIND  STATUS  RISK  TITLE  REQUESTED",
      "int-1  run-1  tool  pending  high  Run send_email  2026-11-29T10:00:00.000Z",
      "int-2  run-2  interrupt  pending  -  Approve refund  2026-11-29T10:01:00.000Z",
      "int-3  run-1  interrupt  pending  -  Answer Which plan  2026-11-29T10:00:00.000Z",
      "3 pending on the server",
      "More: --cursor cursor-2",
      ""
    ].join("\n"));
  });

  it("prints the server's list as one JSON line with --json", async () => {
    const f = await fixture({ body: { ...LIST, next: "cursor-2" } });
    const result = await f.run("list", "--json");
    expect(result.stdout.endsWith("\n") && result.stdout.split("\n").length).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(JSON.parse(JSON.stringify({ ...LIST, next: "cursor-2" })));
  });

  it("says when there are none", async () => {
    const f = await fixture({ body: { approvals: [], pending: 0 } });
    expect((await f.run("list")).stdout).toBe("(no approvals)\n0 pending on the server\n");
  });

  it("refuses invalid filters and arguments before any request", async () => {
    const f = await fixture();
    const invalid = [
      ["list", "--status", "open"], ["list", "--status", "PENDING"], ["list", "--kind", "chat"], ["list", "--limit", "0"],
      ["list", "--limit", "201"], ["list", "--limit", "1.5"], ["list", "--cursor", "c".repeat(4097)], ["list", "--run", "\ud800"],
      ["list", "--thread", ""], ["list", "--offset", "1"], ["list", "extra"], ["list", "--approve"], ["watch"]
    ];
    for (const args of invalid) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(2); expect(result.stderr, args.join(" ")).toMatch(/^error: invalid_request: /);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
});

describe("omega approvals get", () => {
  it("sends one GET /studio/v1/approvals/<id> with the id as one path segment", async () => {
    const f = await fixture();
    expect((await f.run("get", "int/1 ?x")).code).toBe(0);
    expect(f.seen.map(({ method, url }) => ({ method, url }))).toEqual([{ method: "GET", url: "/studio/v1/approvals/int%2F1%20%3Fx" }]);
  });

  it("prints the record: title, detail, risk, subject, allowed decisions, deny effect and who may decide", async () => {
    const f = await fixture();
    const result = await f.run("get", "int-1");
    expect(result.code, result.stderr).toBe(0);
    for (const line of [
      "Approval   int-1", "Title      Run send_email", "Status     pending", "Kind       tool (source studio)", "Run        run-1",
      "Thread     thread-a", "Risk       high",
      "Detail     The agent wants to email the customer. Deny returns a declined result to the model and the run goes on.",
      "Tool       send_email (call call-1)", "Arguments  {\"to\":\"ada@example.com\",\"subject\":\"Refund\"}", "Node       agent (Support agent)",
      "Allowed    approve, deny, edit, respond", "On deny    continue", "Who        roles runs:update", "Requested  2026-11-29T10:00:00.000Z",
      "Links      run /studio/v1/runs/run-1; chat /studio/v1/threads/thread-a"
    ]) expect(result.stdout).toContain(`${line}\n`);
  });

  it("prints a step's approvers, channel and expiry", async () => {
    const f = await fixture({ body: STEP });
    const shown = (await f.run("get", "int-2")).stdout;
    expect(shown).toContain("Thread     -\n");
    expect(shown).toContain("Who        roles runs:update; approvers ada, grace; channel slack\n");
    expect(shown).toContain("Expires    2026-11-30T10:01:00.000Z\n");
    expect(shown).toContain("On deny    stop_run\n");
  });

  it("prints how a decided approval was decided, with the outcome line", async () => {
    const f = await fixture({ body: decided("int-1", "deny", { reason: "wrong customer", actor: { kind: "user", display: "ada (slack)", id: "user:channel:slack:T1:ada" } }) });
    const shown = (await f.run("get", "int-1")).stdout;
    expect(shown).toContain("Status     resolved\n");
    expect(shown).toContain("Decided    2026-11-29T10:05:00.000Z\n");
    expect(shown).toContain("Outcome    Denied by ada (slack): wrong customer\n");
    expect(shown).toContain("Receipt    rcpt-1\n");
  });

  it("prints an edit's changed arguments and a response", async () => {
    const edit = await fixture({ body: decided("int-1", "edit", { edits: { to: "grace@example.com" } }) });
    const shown = (await edit.run("get", "int-1")).stdout;
    expect(shown).toContain("Outcome    Approved by local user\n");
    expect(shown).toContain("Edits      {\"to\":\"grace@example.com\"}\n");
    const respond = await fixture({ body: decided("int-1", "respond", { response: "Ask the customer first." }) });
    const answered = (await respond.run("get", "int-1")).stdout;
    expect(answered).toContain("Outcome    Answered by local user\n");
    expect(answered).toContain("Response   Ask the customer first.\n");
  });

  it("prints the whole record as one JSON line with --json", async () => {
    const f = await fixture({ body: STEP });
    expect(JSON.parse((await f.run("get", "int-2", "--json")).stdout)).toEqual(JSON.parse(JSON.stringify(STEP)));
  });

  it("exits 1 with approval not found on a 404", async () => {
    const f = await fixture({ status: 404, body: { error: { code: "approval_not_found", message: "No approval has the id" } } });
    const result = await f.run("get", "int-9");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: request_failed: approval not found\n");
  });

  it("refuses an id that cannot be one path segment, and a missing or extra argument, before any request", async () => {
    const f = await fixture();
    for (const args of [["get"], ["get", "a", "b"], ["get", "--", ".."], ["get", "x".repeat(4097)], ["get", "int-1", "--status", "all"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ").slice(0, 40)).toBe(2); expect(result.stderr).toMatch(/^error: invalid_request: /);
    }
    expect(f.seen).toEqual([]);
  });
});

describe("omega approvals decide", () => {
  it.each([
    [["--approve"], { decision: "approve" }],
    [["--approve", "--reason", "looks right"], { decision: "approve", reason: "looks right" }],
    [["--deny", "--reason", "wrong customer"], { decision: "deny", reason: "wrong customer" }],
    [["--edit", "to=grace@example.com"], { decision: "edit", edits: { to: "grace@example.com" } }],
    [["--edit", "count=3", "--edit", "flags={\"cc\":true}", "--edit", "note=a=b", "--edit", "empty="],
      { decision: "edit", edits: { count: 3, flags: { cc: true }, note: "a=b", empty: "" } }],
    [["--edit", "quoted=\"3\"", "--reason", "fix address"], { decision: "edit", edits: { quoted: "3" }, reason: "fix address" }],
    [["--respond", "Ask the customer first."], { decision: "respond", response: "Ask the customer first." }],
    [["--answer", "{\"plan\":\"pro\"}"], { decision: "answer", answer: { plan: "pro" } }],
    [["--answer", "\"yes\""], { decision: "answer", answer: "yes" }],
    [["--continue"], { decision: "continue" }]
  ])("%j sends exactly one POST with the body %j", async (options, body) => {
    const f = await fixture();
    const result = await f.run("decide", "int-1", ...options);
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.map((request) => request.method)).toEqual(["GET", "POST"]);
    expect(f.seen[0]).toMatchObject({ method: "GET", url: "/studio/v1/approvals/int-1", authorization: `Bearer ${profileToken}` });
    expect(f.seen[1]).toMatchObject({ method: "POST", url: "/studio/v1/approvals/int-1/decide", authorization: `Bearer ${profileToken}`,
      prefer: "respond-async", idempotency: undefined });
    expect(JSON.parse(f.seen[1]!.body)).toEqual(body);
  });

  it("reads --edits-file as a JSON object, and an --edit on top wins for its key", async () => {
    const f = await fixture();
    const file = join(f.dir, "edits.json"); await writeFile(file, "{\"to\": \"grace@example.com\", \"subject\": \"Refund\"}\n");
    expect((await f.run("decide", "int-1", "--edits-file", file)).code).toBe(0);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ decision: "edit", edits: { to: "grace@example.com", subject: "Refund" } });
    expect((await f.run("decide", "int-1", "--edits-file", file, "--edit", "subject=Refund issued")).code).toBe(0);
    expect(JSON.parse(f.seen[3]!.body)).toEqual({ decision: "edit", edits: { to: "grace@example.com", subject: "Refund issued" } });
  });

  it("--deny without --reason is a usage error (exit 2) before any request", async () => {
    const f = await fixture();
    for (const args of [["decide", "int-1", "--deny"], ["decide", "int-1", "--deny", "--reason", "   "]]) {
      const result = await f.run(...args);
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/^error: invalid_request: --deny needs --reason/);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it("refuses conflicting, missing or malformed decisions with exit 2 before any read or request", async () => {
    const f = await fixture();
    const array = join(f.dir, "array.json"); await writeFile(array, "[1]");
    const empty = join(f.dir, "empty.json"); await writeFile(empty, "{}");
    const many = join(f.dir, "many.json"); await writeFile(many, JSON.stringify(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, i]))));
    const invalid = [
      ["decide", "int-1"], ["decide", "int-1", "--approve", "--continue"], ["decide", "int-1", "--approve", "--deny", "--reason", "x"],
      ["decide", "int-1", "--approve", "--edit", "a=1"], ["decide", "int-1", "--respond", "x", "--answer", "1"],
      ["decide", "int-1", "--edit", "novalue"], ["decide", "int-1", "--edit", "=1"], ["decide", "int-1", "--edit", "a=1", "--edit", "a=2"],
      ["decide", "int-1", "--edit"], ["decide", "int-1", "--edits-file", array], ["decide", "int-1", "--edits-file", empty],
      ["decide", "int-1", "--edits-file", many], ["decide", "int-1", "--edits-file", join(f.dir, "absent.json")],
      ["decide", "int-1", ...Array.from({ length: 101 }, (_, i) => ["--edit", `k${i}=1`]).flat()],
      ["decide", "int-1", "--respond", "   "], ["decide", "int-1", "--respond", "x".repeat(16385)],
      ["decide", "int-1", "--answer", "{plan"], ["decide", "int-1", "--approve", "--reason", "r".repeat(2001)],
      ["decide", "--approve"], ["decide", "a", "b", "--approve"], ["decide", "--", "..", "--approve"],
      ["decide", "int-1", "--approve", "--approve"], ["decide", "int-1", "--reject", "--reason", "x"]
    ];
    for (const args of invalid) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ").slice(0, 60)).toBe(2); expect(result.stderr, args.join(" ").slice(0, 60)).toMatch(/^error: invalid_request: /);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it("prints the decision, its receipt and the outcome line", async () => {
    const approve = await fixture();
    expect((await approve.run("decide", "int-1", "--approve")).stdout).toBe("Decided int-1: approve (receipt rcpt-1)\nApproved by local user\n");
    const deny = await fixture(afterRead({ body: decideAnswer("deny", { reason: "wrong customer", actor: { kind: "operator", display: "operator key", id: "token" } }) }));
    expect((await deny.run("decide", "int-1", "--deny", "--reason", "wrong customer")).stdout)
      .toBe("Decided int-1: deny (receipt rcpt-1)\nDenied by operator key: wrong customer\n");
    const answer = await fixture(afterRead({ body: decideAnswer("continue") }));
    expect((await answer.run("decide", "int-1", "--continue")).stdout).toBe("Decided int-1: continue (receipt rcpt-1)\nContinued by local user\n");
  });

  it("says when the same decision was already taken (duplicate: true), and exits 0", async () => {
    const f = await fixture(afterRead({ body: decideAnswer("approve", {}, { duplicate: true }) }));
    const result = await f.run("decide", "int-1", "--approve");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("Already decided int-1 the same way: approve (receipt rcpt-1); nothing changed\nApproved by local user\n");
    const json = await f.run("decide", "int-1", "--approve", "--json");
    expect(JSON.parse(json.stdout)).toMatchObject({ duplicate: true, approval: { id: "int-1", status: "resolved" } });
  });

  it("prints the whole masked answer as one JSON line with --json", async () => {
    const f = await fixture(afterRead({ body: decideAnswer("deny", { reason: "wrong customer" }) }));
    const result = await f.run("decide", "int-1", "--deny", "--reason", "wrong customer", "--json");
    expect(JSON.parse(result.stdout)).toEqual(JSON.parse(JSON.stringify(decideAnswer("deny", { reason: "wrong customer" }))));
  });

  it("accepts the server's 202 answer as well as 200", async () => {
    const f = await fixture(afterRead({ status: 202 }));
    expect((await f.run("decide", "int-1", "--approve")).code).toBe(0);
  });

  it.each([
    [403, "approval_not_allowed", "APPROVAL_NOT_ALLOWED", "policy", "This step names its approvers and you are not one of them.", "Ask one of: ada, grace."],
    [409, "approval_already_decided", "APPROVAL_ALREADY_DECIDED", "conflict", "This approval was approved by ada.", "Read it with omega approvals get."],
    [422, "invalid_decision", "APPROVAL_DECISION_NOT_ALLOWED", "input", "This approval takes approve or deny.", "Choose one of the allowed decisions."],
    [422, "invalid_decision", "APPROVAL_REASON_REQUIRED", "input", "A deny needs a reason.", "Send the decision again with a reason."]
  ])("a %i names the refusal code %s/%s, its cause and what to do next, after one POST and no retry", async (status, code, refusal, kind, cause, next) => {
    const f = await fixture(afterRead(refusalBody(status, code, refusal, kind, cause, next)));
    const result = await f.run("decide", "int-1", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`error: request_failed: ${refusal}: ${cause} Next: ${next} (HTTP ${status})\n`);
    expect(posts(f.seen)).toHaveLength(1);
  });

  it("names the server's code on a 403, 409 or 422 without a refusal, and masks a refusal that holds the bearer", async () => {
    for (const [status, code] of [[403, "forbidden"], [409, "approval_already_decided"], [422, "invalid_decision"]] as const) {
      const f = await fixture(afterRead({ status, body: { error: { code, message: "refused" } } }));
      const result = await f.run("decide", "int-1", "--approve");
      expect(result.code, String(status)).toBe(1);
      expect(result.stderr, String(status)).toMatch(new RegExp(`^error: request_failed: ${code}: .*HTTP ${status}`));
      expect(posts(f.seen)).toHaveLength(1);
    }
    const sneaky = await fixture(afterRead(refusalBody(403, "approval_not_allowed", "APPROVAL_NOT_ALLOWED", "policy", `token ${profileToken}`, `use ${profileToken}`)));
    const masked = await sneaky.run("decide", "int-1", "--approve");
    expect(masked.code).toBe(1); expect(masked.stderr.includes(profileToken)).toBe(false);
    expect(masked.stderr).toMatch(/^error: request_failed: APPROVAL_NOT_ALLOWED: /);
  });

  it("exits 1 with approval not found on a 404, after one POST", async () => {
    const f = await fixture(afterRead({ status: 404, body: { error: { code: "approval_not_found", message: "No approval" } } }));
    const result = await f.run("decide", "int-9", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: request_failed: approval not found\n");
    expect(posts(f.seen)).toHaveLength(1);
  });

  it("refuses a redirect without following it, and does not retry a server error", async () => {
    const redirect = await fixture(afterRead({ status: 307, location: "http://127.0.0.1:9/elsewhere" }));
    const moved = await redirect.run("decide", "int-1", "--approve");
    expect(moved.code).toBe(1); expect(moved.stderr).toMatch(/redirects are refused/);
    expect(posts(redirect.seen)).toHaveLength(1);
    const failing = await fixture(afterRead({ status: 503 }));
    expect((await failing.run("decide", "int-1", "--approve")).code).toBe(1);
    expect(posts(failing.seen)).toHaveLength(1);
  });
});

describe("omega approvals: responses are checked and output is masked", () => {
  it.each([
    ["no list", { pending: 0 }], ["a null body", null], ["a record without its schema", { approvals: [{ ...record("int-1"), schema: "x" }], pending: 1 }],
    ["a record with a numeric runId", { approvals: [{ ...record("int-1"), runId: 7 }], pending: 1 }],
    ["a record whose allowed is not a list", { approvals: [{ ...record("int-1"), allowed: "approve" }], pending: 1 }],
    ["a pending count that is not a whole number", { approvals: [], pending: "3" }], ["a next cursor that is not text", { approvals: [], pending: 0, next: 2 }]
  ])("list exits 1 with an invalid response line for %s", async (_kind, body) => {
    const f = await fixture({ body });
    const result = await f.run("list");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: invalid_response: GET \/studio\/v1\/approvals answered without a list of approvals/);
  });

  it("get and decide exit 1 when the answer is not an approval", async () => {
    const get = await fixture({ body: { id: "int-1" } });
    expect((await get.run("get", "int-1")).stderr).toMatch(/^error: invalid_response: GET \/studio\/v1\/approvals\/int-1 answered without an approval/);
    const decide = await fixture(afterRead({ body: { receiptId: "rcpt-1" } }));
    const result = await decide.run("decide", "int-1", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: invalid_response: POST \/studio\/v1\/approvals\/int-1\/decide answered without the decided approval/);
  });

  it("masks the bearer in the final output, human and JSON", async () => {
    const leaky = record("int-1", { title: `token ${profileToken}`, detail: `why ${profileToken}`,
      subject: { tool: "send_email", arguments: { secret: profileToken } } });
    const f = await fixture((method, path) => method === "POST" ? { body: { approval: { ...leaky, status: "resolved",
      resolution: { decision: "approve", actor: { kind: "user", display: profileToken } } } } }
      : path.endsWith("/approvals") ? { body: { approvals: [leaky], pending: 1 } } : { body: leaky });
    for (const args of [["list"], ["list", "--json"], ["get", "int-1"], ["get", "int-1", "--json"], ["decide", "int-1", "--approve"],
      ["decide", "int-1", "--approve", "--json"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.stdout.includes(profileToken), args.join(" ")).toBe(false);
      expect(result.stdout, args.join(" ")).toMatch(/\[redacted\]/);
    }
  });

  it("prints its usage for --help, help and no action, without a request", async () => {
    const f = await fixture();
    for (const args of [[], ["help"], ["--help"], ["decide", "--help"]]) {
      const result = await f.run(...args);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/omega approvals list/); expect(result.stdout).toMatch(/omega approvals get/);
      expect(result.stdout).toMatch(/omega approvals decide <approvalId> \(--approve \| --deny --reason <text> \| --edit <key=value>/);
      expect(result.stdout).toMatch(/OMEGA_APPROVALS_SERVER and OMEGA_APPROVALS_TOKEN_FILE/);
    }
    expect(f.seen).toEqual([]);
  });
});

describe("omega approvals: the outcome line is the protocol's", () => {
  it("matches approvalOutcomeLine in packages/studio-protocol for every decision", async () => {
    const { approvalOutcomeLine: local } = await import("./approvals-command.js");
    // The CLI package does not depend on @omega/studio-protocol; the protocol's source is loaded here only to pin parity.
    const protocolPath = new URL("../../studio-protocol/src/approvals.ts", import.meta.url).href;
    const protocol = (await import(protocolPath)) as { approvalOutcomeLine: (decision: string, display: string, reason?: string) => string };
    for (const decision of ["approve", "deny", "edit", "respond", "answer", "continue"] as const) {
      expect(local(decision, "ada (slack)", "wrong customer"), decision).toBe(protocol.approvalOutcomeLine(decision, "ada (slack)", "wrong customer"));
      expect(local(decision, "local user"), decision).toBe(protocol.approvalOutcomeLine(decision, "local user"));
      expect(local(decision, "local user", "   "), decision).toBe(protocol.approvalOutcomeLine(decision, "local user", "   "));
    }
  });
});

const SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

describe("omega approvals get: the subject hash and the approve reason", () => {
  it("prints the subject hash and an approve's reason for a resolved tool approval", async () => {
    const f = await fixture({ body: { ...decided("int-1", "approve", { reason: "checked the address" }), subjectSha256: SHA } });
    const result = await f.run("get", "int-1");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Subject    ${SHA}\n`);
    expect(result.stdout).toContain("Reason     checked the address\n");
  });

  it("prints a deny's reason once, in the Outcome line", async () => {
    const f = await fixture({ body: { ...decided("int-1", "deny", { reason: "wrong customer" }), subjectSha256: SHA } });
    const shown = (await f.run("get", "int-1")).stdout;
    expect(shown).toContain(`Subject    ${SHA}\n`);
    expect(shown).toContain("Outcome    Denied by local user: wrong customer\n");
    expect(shown).not.toMatch(/^Reason /m);
  });

  it("omits the Subject line when the record has no 64-hex subjectSha256", async () => {
    const f = await fixture({ body: { ...record("int-1"), subjectSha256: "not-a-hash" } });
    expect((await f.run("get", "int-1")).stdout).not.toMatch(/^Subject /m);
  });
});

describe("omega approvals decide: the subject hash the person saw", () => {
  const pending = (sha: string | undefined) => ({ ...record("int-1"), ...(sha === undefined ? {} : { subjectSha256: sha }) });
  const serve = (sha: string | undefined) => (method: string): Reply => method === "POST" ? { body: decideAnswer("approve") } : { body: pending(sha) };

  it("without --subject-sha256 reads the record with one GET, then sends one POST carrying its subjectSha256", async () => {
    const f = await fixture(serve(SHA));
    const result = await f.run("decide", "int-1", "--approve");
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.map((request) => `${request.method} ${request.url}`)).toEqual(["GET /studio/v1/approvals/int-1", "POST /studio/v1/approvals/int-1/decide"]);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ decision: "approve", subjectSha256: SHA });
  });

  it("omits subjectSha256 from the POST when the record has none", async () => {
    const f = await fixture(serve(undefined));
    const result = await f.run("decide", "int-1", "--approve");
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.map((request) => request.method)).toEqual(["GET", "POST"]);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ decision: "approve" });
  });

  it("with --subject-sha256 sends that value, not the record's, in one POST", async () => {
    const f = await fixture(serve(OTHER_SHA));
    const result = await f.run("decide", "int-1", "--approve", "--subject-sha256", SHA);
    expect(result.code, result.stderr).toBe(0);
    // The design does not require a read first; the pinned value is what counts.
    const posts = f.seen.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]!.body)).toEqual({ decision: "approve", subjectSha256: SHA });
  });

  it.each(["abc", SHA.toUpperCase(), `${SHA}0`, SHA.slice(1), `${SHA.slice(0, 63)}g`, ""])("refuses --subject-sha256 %j with exit 2 before any request", async (value) => {
    const f = await fixture(serve(SHA));
    const result = await f.run("decide", "int-1", "--approve", "--subject-sha256", value);
    expect(result.code).toBe(2);
    // An empty value is refused by the shared option parser (Missing value) before check() runs.
    expect(result.stderr).toMatch(/--subject-sha256 is 64 lowercase hex|Missing value for --subject-sha256/);
    expect(f.seen).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("prints the server's refusal code on a 409 APPROVAL_SUBJECT_CHANGED, after one POST", async () => {
    const f = await fixture((method) => method === "POST"
      ? refusalBody(409, "approval_subject_changed", "APPROVAL_SUBJECT_CHANGED", "state", "The request changed after you looked.", "Run omega approvals get and decide again.")
      : { body: pending(SHA) });
    const result = await f.run("decide", "int-1", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: request_failed: APPROVAL_SUBJECT_CHANGED: The request changed after you looked. Next: Run omega approvals get and decide again. (HTTP 409)\n");
    expect(f.seen.filter((request) => request.method === "POST")).toHaveLength(1);
  });
});

describe("omega approvals decide: the read before the decision", () => {
  it("a refused read (403) posts nothing and says how to decide without the read", async () => {
    const f = await fixture((method) => method === "GET" ? { status: 403, body: { error: { code: "forbidden", message: "runs:read" } } } : { body: decideAnswer("approve") });
    const result = await f.run("decide", "int-1", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: request_failed: reading the approval before deciding was refused (HTTP 403): the read needs read access to runs. Pass --subject-sha256 <hex> to decide without the read.\n");
    expect(f.seen.map((request) => request.method)).toEqual(["GET"]);
  });

  it("an unknown id on the read is approval not found, and nothing is posted", async () => {
    const f = await fixture((method) => method === "GET" ? { status: 404, body: { error: { code: "approval_not_found", message: "none" } } } : { body: decideAnswer("approve") });
    const result = await f.run("decide", "int-1", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/approval not found/);
    expect(f.seen.map((request) => request.method)).toEqual(["GET"]);
  });

  it("with --subject-sha256 a token that may not read still decides: one POST and no GET", async () => {
    const f = await fixture((method) => method === "GET" ? { status: 403, body: { error: { code: "forbidden", message: "runs:read" } } } : { body: decideAnswer("approve") });
    const result = await f.run("decide", "int-1", "--approve", "--subject-sha256", "a".repeat(64));
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.map((request) => request.method)).toEqual(["POST"]);
  });
});
