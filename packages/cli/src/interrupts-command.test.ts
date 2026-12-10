import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

// Loaded per test, so a missing command fails each test by its own name.
async function interruptsCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./interrupts-command.js");
  return module.interruptsCommand(args, io);
}

const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "interrupts-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
// Wire fixtures follow packages/studio-protocol/src/interrupt.ts (StudioInterrupt, StudioInterruptList,
// StudioInterruptResolved) and the routes in packages/studio/src/interrupts/routes.ts.
const interrupt = (id: string, extra: Record<string, unknown> = {}) => ({
  id, runId: "run-1", threadId: "thread-a", entryId: "support", workflowId: "wf-1", kind: "approval", nodeId: "approve",
  label: "Approve refund", key: `approval-${id}`, checkpointId: "cp-1", reason: "Refund over the limit needs a person.",
  input: { amount: 120 }, answerSchema: null, breakpoint: null, decisions: ["approve", "reject"], status: "pending",
  createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:00:00.000Z", expiresAt: null, resolution: null, ...extra
});
const WAIT = interrupt("int-2", {
  kind: "wait", nodeId: "ask", label: null, reason: "Which plan should the customer move to?", threadId: null, runId: "run-2",
  answerSchema: { type: "object", properties: { plan: { type: "string" } }, required: ["plan"] }, decisions: ["answer"]
});
const BREAKPOINT = interrupt("int-3", {
  kind: "breakpoint", nodeId: "final", label: null, reason: "Paused before final.", decisions: ["continue"],
  breakpoint: { before: ["final"], after: [], nextNodeIds: ["final"] }
});
const RESOLVED = interrupt("int-4", {
  status: "resolved",
  resolution: { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: "2026-11-18T10:05:00.000Z", receiptId: "rcpt-4" }
});
const LIST = { interrupts: [interrupt("int-1"), WAIT, BREAKPOINT], pending: 3, lastEventId: "9" };
const RECEIPT = { id: "rcpt-1", kind: "interrupt.resolved", at: "2026-11-18T10:06:00.000Z" };
const RUN = { id: "run-1", status: "running" };
const resolvedAnswer = (decision: string, extra: Record<string, unknown> = {}) => ({
  interrupt: interrupt("int-1", { status: "resolved", resolution: { decision, reason: null, answer: null, actor: "local",
    resolvedAt: "2026-11-18T10:06:00.000Z", receiptId: "rcpt-1", ...extra } }),
  receipt: RECEIPT, run: RUN
});

interface Reply { status?: number; body?: unknown; raw?: string; location?: string }
interface Seen { method: string; url: string; authorization: string | undefined; prefer: string | undefined; idempotency: string | undefined; body: string }

async function fixture(reply: Reply | ((method: string, path: string) => Reply) = {}) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_INTERRUPTS_SERVER", undefined); vi.stubEnv("OMEGA_INTERRUPTS_TOKEN_FILE", undefined);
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
      const fallback = method === "POST" ? resolvedAnswer("approve") : path.endsWith("/interrupts") ? LIST : interrupt("int-1");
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
    const code = await interruptsCommand(args, { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } });
    if (code !== 0) expect(stdout, "a failure leaves stdout empty").toBe("");
    return { code, stdout, stderr };
  };
  const ids = (stdout: string) => (JSON.parse(stdout) as { interrupts: { id: string }[] }).interrupts.map((item) => item.id);
  return { dir, url, tokenFile, envFile, flagFile, seen, run, profile, fetcher, ids };
}

describe("omega interrupts: the connection is a matched pair, flags then environment then the active profile", () => {
  type Half = "none" | "pair" | "server" | "file";
  const halves: Half[] = ["none", "pair", "server", "file"];
  const cases = halves.flatMap((flags) => halves.map((environment) => [flags, environment] as const));
  it.each(cases)("flags %s, environment %s", async (flags, environment) => {
    const f = await fixture();
    const args = ["list", "--json"];
    if (flags === "pair" || flags === "server") args.push("--server", f.url);
    if (flags === "pair" || flags === "file") args.push("--token-file", f.flagFile);
    if (environment === "pair" || environment === "server") vi.stubEnv("OMEGA_INTERRUPTS_SERVER", f.url);
    if (environment === "pair" || environment === "file") vi.stubEnv("OMEGA_INTERRUPTS_TOKEN_FILE", f.envFile);
    const result = await f.run(...args);
    // The highest tier with any value is the one used, and it must be complete.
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
    const none = await f.run("resolve", "int-1", "--approve");
    expect(none.code).toBe(2); expect(none.stderr).toMatch(/OMEGA_INTERRUPTS_SERVER and OMEGA_INTERRUPTS_TOKEN_FILE/);
    expect(f.seen).toEqual([]);
  });

  it("refuses a server URL the parser would repair, plain HTTP off loopback, and a short token, before any request", async () => {
    const f = await fixture();
    for (const server of ["http://127.0.0.1\\@evil.invalid", "http://127.1", "http:///127.0.0.1", "http://example.invalid", "https://a b.com"]) {
      const result = await f.run("resolve", "int-1", "--approve", "--server", server, "--token-file", f.flagFile);
      expect(result.code, server).toBe(2); expect(result.stderr, server).toMatch(/server/i);
    }
    const short = join(f.dir, "short"); await writeFile(short, "too-short");
    expect((await f.run("list", "--server", f.url, "--token-file", short)).code).toBe(2);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each(["missing", "directory"] as const)("an environment token file that is %s exits 2 naming its source, with no request", async (kind) => {
    const f = await fixture();
    vi.stubEnv("OMEGA_INTERRUPTS_SERVER", f.url);
    vi.stubEnv("OMEGA_INTERRUPTS_TOKEN_FILE", kind === "missing" ? join(f.dir, "absent-token") : f.dir);
    const result = await f.run("list");
    expect(result.code).toBe(2);
    expect(result.stderr).toBe("error: invalid_request: Cannot read the token file named by OMEGA_INTERRUPTS_TOKEN_FILE.\n");
    expect(f.seen).toEqual([]);
  });
});

describe("omega interrupts list", () => {
  it("sends one GET /studio/v1/interrupts under a server path, with no filters by default", async () => {
    const f = await fixture();
    expect((await f.run("list", "--server", `${f.url}/studio/v1/`, "--token-file", f.flagFile)).code).toBe(0);
    expect(f.seen.map(({ method, url }) => ({ method, url }))).toEqual([{ method: "GET", url: "/studio/v1/interrupts" }]);
  });

  it("sends --status, --thread and --run as the server's status, threadId and runId filters", async () => {
    const f = await fixture();
    expect((await f.run("list", "--status", "all", "--thread", "thread a/1", "--run", "run-1")).code).toBe(0);
    const query = new URL(f.seen[0]!.url, "http://localhost").searchParams;
    expect([...query.keys()].sort()).toEqual(["runId", "status", "threadId"]);
    expect(query.get("status")).toBe("all"); expect(query.get("threadId")).toBe("thread a/1"); expect(query.get("runId")).toBe("run-1");
    for (const status of ["pending", "resolved", "withdrawn"]) {
      expect((await f.run("list", "--status", status)).code, status).toBe(0);
      expect(new URL(f.seen.at(-1)!.url, "http://localhost").searchParams.get("status")).toBe(status);
    }
  });

  it("pages the server's list here: --limit and --offset are never sent", async () => {
    const many = Array.from({ length: 12 }, (_, index) => interrupt(`int-${String(index).padStart(2, "0")}`));
    const f = await fixture({ body: { interrupts: many, pending: 12, lastEventId: null } });
    expect(f.ids((await f.run("list", "--json")).stdout)).toHaveLength(12);
    expect(f.ids((await f.run("list", "--limit", "3", "--offset", "4", "--json")).stdout)).toEqual(["int-04", "int-05", "int-06"]);
    expect(f.ids((await f.run("list", "--offset", "11", "--json")).stdout)).toEqual(["int-11"]);
    expect(f.ids((await f.run("list", "--offset", "12", "--json")).stdout)).toEqual([]);
    expect(f.seen.every((request) => request.url === "/studio/v1/interrupts")).toBe(true);
  });

  it("prints a table of id, run, thread, kind, status, summary and created time", async () => {
    const f = await fixture();
    const result = await f.run("list");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe([
      "ID  RUN  THREAD  KIND  STATUS  SUMMARY  CREATED",
      "int-1  run-1  thread-a  approval  pending  Approve refund  2026-11-18T10:00:00.000Z",
      "int-2  run-2  -  wait  pending  Which plan should the customer move to?  2026-11-18T10:00:00.000Z",
      "int-3  run-1  thread-a  breakpoint  pending  Paused before final.  2026-11-18T10:00:00.000Z",
      "3 pending on the server",
      ""
    ].join("\n"));
  });

  it("cuts a long summary for display and keeps control characters off the line", async () => {
    const f = await fixture({ body: { interrupts: [interrupt("int-1", { label: `line one\nline two ${"word ".repeat(40)}` })], pending: 1, lastEventId: null } });
    const lines = (await f.run("list")).stdout.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]!).toMatch(/^int-1 {2}run-1 {2}thread-a {2}approval {2}pending {2}line one line two /);
    expect(lines[1]!.length).toBeLessThan(200);
  });

  it("prints the interrupts and the pending count as one JSON line with --json", async () => {
    const f = await fixture();
    const result = await f.run("list", "--json");
    expect(result.stdout.endsWith("\n") && result.stdout.split("\n").length).toBe(2);
    const answer = JSON.parse(result.stdout) as { interrupts: Record<string, unknown>[]; pending: number };
    expect(answer.pending).toBe(3);
    expect(answer.interrupts[1]).toMatchObject({ id: "int-2", runId: "run-2", threadId: null, kind: "wait", status: "pending",
      reason: "Which plan should the customer move to?", decisions: ["answer"] });
  });

  it("says when there are none", async () => {
    const f = await fixture({ body: { interrupts: [], pending: 0, lastEventId: null } });
    expect((await f.run("list")).stdout).toBe("(no interrupts)\n0 pending on the server\n");
    expect(JSON.parse((await f.run("list", "--json")).stdout)).toEqual({ interrupts: [], pending: 0 });
  });

  it("refuses invalid filters, paging and arguments before any request", async () => {
    const f = await fixture();
    const invalid = [
      ["list", "--status", "open"], ["list", "--status", "PENDING"], ["list", "--status", ""], ["list", "--limit", "0"],
      ["list", "--limit", "1001"], ["list", "--limit", "1.5"], ["list", "--offset", "-1"], ["list", "--offset", "1e3"],
      ["list", "--thread", ""], ["list", "--run"], ["list", "--thread", "\ud800"], ["list", "--run", "r".repeat(4097)],
      ["list", "extra"], ["list", "--bogus"], ["list", "--status", "all", "--status", "pending"], ["list", "--approve"], ["watch"]
    ];
    for (const args of invalid) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(2); expect(result.stderr, args.join(" ")).toMatch(/^error: invalid_request: /);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
});

describe("omega interrupts get", () => {
  it("sends one GET /studio/v1/interrupts/<id> with the id as one path segment", async () => {
    const f = await fixture();
    expect((await f.run("get", "int/1 ?x")).code).toBe(0);
    expect(f.seen.map(({ method, url }) => ({ method, url }))).toEqual([{ method: "GET", url: "/studio/v1/interrupts/int%2F1%20%3Fx" }]);
  });

  it("prints the whole question, the decisions it takes and its input", async () => {
    const long = `Should the refund go ahead? ${"context ".repeat(60)}end`;
    const f = await fixture({ body: interrupt("int-1", { reason: long }) });
    const result = await f.run("get", "int-1");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Interrupt  int-1\n");
    expect(result.stdout).toContain("Status     pending\n");
    expect(result.stdout).toContain("Kind       approval\n");
    expect(result.stdout).toContain("Run        run-1\n");
    expect(result.stdout).toContain("Thread     thread-a\n");
    expect(result.stdout).toContain("Node       approve (Approve refund)\n");
    expect(result.stdout).toContain(`Reason     ${long}\n`);
    expect(result.stdout).toContain("Decisions  approve, reject\n");
    expect(result.stdout).toContain("Input      {\"amount\":120}\n");
  });

  it("prints a wait's answer schema and a breakpoint's nodes", async () => {
    const wait = await fixture({ body: WAIT });
    const shown = (await wait.run("get", "int-2")).stdout;
    expect(shown).toContain("Thread     -\n");
    expect(shown).toContain("Schema     {\"type\":\"object\",\"properties\":{\"plan\":{\"type\":\"string\"}},\"required\":[\"plan\"]}\n");
    const paused = await fixture({ body: BREAKPOINT });
    expect((await paused.run("get", "int-3")).stdout).toContain("Breakpoint before final; after -; next final\n");
  });

  it("names the tool a tool interrupt asks about", async () => {
    const f = await fixture({ body: interrupt("int-5", { kind: "tool", decisions: ["approve", "reject"],
      tool: { toolName: "send_email", callId: "call-1", inputSchema: null, tag: "writes", risk: "high" } }) });
    expect((await f.run("get", "int-5")).stdout).toContain("Tool       send_email (risk high)\n");
  });

  it("prints how a resolved interrupt was decided", async () => {
    const f = await fixture({ body: RESOLVED });
    const shown = (await f.run("get", "int-4")).stdout;
    expect(shown).toContain("Status     resolved\n");
    expect(shown).toContain("Resolved   approve by you (local) at 2026-11-18T10:05:00.000Z (receipt rcpt-4)\n");
  });

  it("prints the whole masked interrupt as one JSON line with --json", async () => {
    const f = await fixture({ body: WAIT });
    const result = await f.run("get", "int-2", "--json");
    expect(JSON.parse(result.stdout)).toEqual(WAIT);
  });

  it("exits 1 with interrupt not found on a 404", async () => {
    const f = await fixture({ status: 404, body: { error: { code: "interrupt_not_found", message: "No interrupt has the id" } } });
    const result = await f.run("get", "int-9");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: request_failed: interrupt not found\n");
  });

  it("refuses an id that cannot be one path segment, and a missing or extra argument, before any request", async () => {
    const f = await fixture();
    for (const args of [["get"], ["get", "a", "b"], ["get", "--", "."], ["get", "--", ".."], ["get", "x".repeat(4097)], ["get", "int-1", "--status", "all"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ").slice(0, 40)).toBe(2); expect(result.stderr).toMatch(/^error: invalid_request: /);
    }
    expect(f.seen).toEqual([]);
  });
});

describe("omega interrupts resolve", () => {
  it.each([
    [["--approve"], { decision: "approve" }],
    [["--approve", "--reason", "looks right"], { decision: "approve", reason: "looks right" }],
    [["--reject", "--reason", "over budget"], { decision: "reject", reason: "over budget" }],
    [["--answer", "{\"plan\":\"pro\"}"], { decision: "answer", answer: { plan: "pro" } }],
    [["--answer", "null"], { decision: "answer", answer: null }],
    [["--answer", "\"yes\""], { decision: "answer", answer: "yes" }],
    [["--continue"], { decision: "continue" }]
  ])("%j sends exactly one POST with the body %j", async (options, body) => {
    const f = await fixture();
    const result = await f.run("resolve", "int-1", ...options);
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "POST", url: "/studio/v1/interrupts/int-1/resolve", authorization: `Bearer ${profileToken}`,
      prefer: "respond-async", idempotency: undefined });
    expect(JSON.parse(f.seen[0]!.body)).toEqual(body);
  });

  it("reads --answer-file as JSON from a regular file", async () => {
    const f = await fixture();
    const file = join(f.dir, "answer.json"); await writeFile(file, "{\"plan\": \"team\"}\n");
    expect((await f.run("resolve", "int-2", "--answer-file", file)).code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ decision: "answer", answer: { plan: "team" } });
  });

  it("refuses an --answer-file that is missing, a directory, a link to a non-file, over 1 MiB, or not JSON, without a request", async () => {
    const f = await fixture();
    const big = join(f.dir, "big.json"); await writeFile(big, `"${"x".repeat(1048576)}"`);
    const bad = join(f.dir, "bad.json"); await writeFile(bad, "{plan: pro}");
    const link = join(f.dir, "link"); await symlink(f.dir, link);
    for (const file of [join(f.dir, "absent.json"), f.dir, link, big, bad]) {
      const result = await f.run("resolve", "int-2", "--answer-file", file);
      expect(result.code, file).toBe(2);
      expect(result.stderr).toMatch(/^error: invalid_request: .*--answer-file/);
      expect(result.stderr.includes(f.dir)).toBe(false);
    }
    expect(f.seen).toEqual([]);
  });

  it("prints the decision, its receipt and the run", async () => {
    const f = await fixture();
    const result = await f.run("resolve", "int-1", "--approve");
    expect(result.stdout).toBe("Resolved int-1: approve (receipt rcpt-1); run run-1 is running\n");
  });

  it("prints the whole masked answer as one JSON line with --json", async () => {
    const f = await fixture({ body: resolvedAnswer("reject", { reason: "over budget" }) });
    const result = await f.run("resolve", "int-1", "--reject", "--reason", "over budget", "--json");
    expect(JSON.parse(result.stdout)).toEqual(resolvedAnswer("reject", { reason: "over budget" }));
  });

  it("accepts the server's 202 answer as well as 200", async () => {
    const f = await fixture({ status: 202 });
    expect((await f.run("resolve", "int-1", "--approve")).code).toBe(0);
  });

  it("refuses conflicting or missing decisions, and a bad reason or answer, with exit 2 before any read or request", async () => {
    const f = await fixture();
    const answerFile = join(f.dir, "answer.json"); await writeFile(answerFile, "1");
    // A missing --answer-file is not read either: the conflict is refused first.
    const absent = join(f.dir, "absent.json");
    const invalid = [
      ["resolve", "int-1"], ["resolve", "int-1", "--approve", "--reject", "--reason", "x"], ["resolve", "int-1", "--approve", "--continue"],
      ["resolve", "int-1", "--answer", "1", "--answer-file", answerFile], ["resolve", "int-1", "--answer-file", absent, "--approve"],
      ["resolve", "int-1", "--reject"], ["resolve", "int-1", "--reject", "--reason", "   "], ["resolve", "int-1", "--approve", "--reason", "r".repeat(2001)],
      ["resolve", "int-1", "--answer", "{plan"], ["resolve", "int-1", "--answer", "--approve"], ["resolve", "--approve"],
      ["resolve", "a", "b", "--approve"], ["resolve", "--", "..", "--approve"], ["resolve", "int-1", "--approve", "--status", "all"],
      ["resolve", "int-1", "--approve", "--approve"]
    ];
    for (const args of invalid) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ").slice(0, 60)).toBe(2); expect(result.stderr, args.join(" ").slice(0, 60)).toMatch(/^error: invalid_request: /);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it("exits 1 with interrupt not found on a 404, after one POST", async () => {
    const f = await fixture({ status: 404, body: { error: { code: "interrupt_not_found", message: "No interrupt" } } });
    const result = await f.run("resolve", "int-9", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: request_failed: interrupt not found\n");
    expect(f.seen).toHaveLength(1);
  });

  it("exits 1 naming the server's code on a 409, and never retries", async () => {
    const f = await fixture({ status: 409, body: { error: { code: "interrupt_already_resolved", message: `won by ${profileToken}`, details: { receiptId: "rcpt-0" } } } });
    const result = await f.run("resolve", "int-1", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: request_failed: interrupt_already_resolved: /);
    expect(result.stderr).toMatch(/HTTP 409/);
    expect(result.stderr.includes(profileToken)).toBe(false);
    expect(f.seen).toHaveLength(1);
  });

  it("names the server's code on a 400 or 422, and masks a code that holds the bearer", async () => {
    const unprocessable = await fixture({ status: 422, body: { error: { code: "invalid_request", message: "answer breaks the schema" } } });
    const refused = await unprocessable.run("resolve", "int-2", "--answer", "1");
    expect(refused.code).toBe(1); expect(refused.stderr).toMatch(/^error: request_failed: invalid_request: .*HTTP 422/);
    const sneaky = await fixture({ status: 409, body: { error: { code: profileToken } } });
    const masked = await sneaky.run("resolve", "int-1", "--approve");
    expect(masked.code).toBe(1); expect(masked.stderr.includes(profileToken)).toBe(false);
    const shapeless = await fixture({ status: 409, raw: "not json" });
    const plain = await shapeless.run("resolve", "int-1", "--approve");
    expect(plain.code).toBe(1); expect(plain.stderr).toMatch(/^error: request_failed: .*HTTP 409/);
  });

  it("refuses a redirect without following it", async () => {
    const f = await fixture({ status: 307, location: "http://127.0.0.1:9/elsewhere" });
    const result = await f.run("resolve", "int-1", "--approve");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/redirects are refused/);
    expect(f.seen).toHaveLength(1);
  });
});

describe("omega interrupts: responses are checked and output is masked", () => {
  it.each([
    ["no list", { pending: 0 }], ["a list that is not an array", { interrupts: {}, pending: 0 }], ["a null body", null],
    ["an interrupt with no id", { interrupts: [{ ...LIST.interrupts[0], id: "" }], pending: 1 }],
    ["an interrupt with a numeric runId", { interrupts: [{ ...LIST.interrupts[0], runId: 7 }], pending: 1 }],
    ["an interrupt with an object threadId", { interrupts: [{ ...LIST.interrupts[0], threadId: {} }], pending: 1 }],
    ["an interrupt that is a string", { interrupts: ["int-1"], pending: 1 }],
    ["a pending count that is not a whole number", { interrupts: [], pending: "3" }]
  ])("list exits 1 with an invalid response line for %s", async (_kind, body) => {
    const f = await fixture({ body });
    const result = await f.run("list");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: invalid_response: GET \/studio\/v1\/interrupts answered without a list of interrupts/);
  });

  it("get and resolve exit 1 when the answer is not an interrupt", async () => {
    const get = await fixture({ body: { id: "int-1" } });
    expect((await get.run("get", "int-1")).stderr).toMatch(/^error: invalid_response: GET \/studio\/v1\/interrupts\/int-1 answered without an interrupt/);
    const resolve = await fixture({ body: { receipt: RECEIPT } });
    const result = await resolve.run("resolve", "int-1", "--approve");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: invalid_response: POST \/studio\/v1\/interrupts\/int-1\/resolve answered without/);
  });

  it("exits 1 on an HTTP error, invalid JSON, or a body over 1 MiB", async () => {
    for (const reply of [{ status: 500 }, { raw: "{" }, { raw: JSON.stringify({ ...LIST, pad: "x".repeat(1048577) }) }]) {
      const f = await fixture(reply);
      const result = await f.run("list", "--json");
      expect(result.code, JSON.stringify(reply).slice(0, 40)).toBe(1); expect(result.stderr).toMatch(/^error: request_failed: /);
    }
  });

  it("masks the bearer in the final output, human and JSON", async () => {
    const leaky = interrupt("int-1", { label: `token ${profileToken}`, reason: `why ${profileToken}`, input: { secret: profileToken } });
    const f = await fixture((method, path) => method === "POST" ? { body: { ...resolvedAnswer("approve"), interrupt: leaky } }
      : path.endsWith("/interrupts") ? { body: { interrupts: [leaky], pending: 1, lastEventId: null } } : { body: leaky });
    for (const args of [["list"], ["list", "--json"], ["get", "int-1"], ["get", "int-1", "--json"], ["resolve", "int-1", "--approve", "--json"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.stdout.includes(profileToken), args.join(" ")).toBe(false);
      expect(result.stdout, args.join(" ")).toMatch(/\[redacted\]/);
    }
  });

  it("masks a bearer that a list summary cut would split", async () => {
    for (const at of [50, 60, 70, 79]) {
      const label = `${"a".repeat(at)}${profileToken} tail`;
      const f = await fixture({ body: { interrupts: [interrupt("int-1", { label })], pending: 1, lastEventId: null } });
      const result = await f.run("list");
      expect(result.code, String(at)).toBe(0);
      expect(result.stdout.includes(profileToken.slice(0, 8)), String(at)).toBe(false);
    }
  });

  it("prints its usage for --help, help and no action, without a request", async () => {
    const f = await fixture();
    for (const args of [[], ["help"], ["--help"], ["resolve", "--help"]]) {
      const result = await f.run(...args);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/omega interrupts list/); expect(result.stdout).toMatch(/omega interrupts get/);
      expect(result.stdout).toMatch(/omega interrupts resolve/);
      expect(result.stdout).toMatch(/OMEGA_INTERRUPTS_SERVER and OMEGA_INTERRUPTS_TOKEN_FILE/);
    }
    expect(f.seen).toEqual([]);
  });
});
