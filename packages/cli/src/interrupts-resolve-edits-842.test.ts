import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { validateAndMergeInterruptEdits } from "./interrupt-edits.js";
import { EDITED_VALUE_WITHHELD, REVIEWER_NOTE_WITHHELD } from "./interrupt-decision-words.js";
import { ownField } from "./own-fields.js";

async function interruptsCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./interrupts-command.js");
  return module.interruptsCommand(args, io);
}

const directories: string[] = [];
const servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "interrupts-resolve-edits-842-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const profileToken = "profile-fixture-token-0123456789";

const REFUND_SCHEMA = {
  type: "object",
  properties: {
    order: { type: "string", minLength: 1 },
    amount: { type: "number", minimum: 1, maximum: 100 },
    currency: { type: "string", enum: ["USD", "EUR"] },
    urgent: { type: "boolean" }
  },
  required: ["order", "amount"],
  additionalProperties: false
};

const pendingToolInterrupt = (extra: Record<string, unknown> = {}) => ({
  id: "int-refund-1",
  runId: "run-1",
  threadId: "thread-a",
  entryId: "desk",
  workflowId: "desk",
  kind: "tool",
  nodeId: "refund",
  label: "issue_refund",
  key: "refund-1",
  checkpointId: "cp-1",
  reason: "Refund needs review.",
  input: { order: "A-1001", amount: 80, currency: "USD" },
  answerSchema: null,
  breakpoint: null,
  tool: { toolName: "issue_refund", callId: "call-1", tag: null, risk: "high", inputSchema: REFUND_SCHEMA },
  decisions: ["approve", "reject", "respond"],
  status: "pending",
  createdAt: "2026-11-18T10:00:00.000Z",
  updatedAt: "2026-11-18T10:00:00.000Z",
  expiresAt: null,
  resolution: null,
  ...extra
});

const pendingApprovalInterrupt = (extra: Record<string, unknown> = {}) => ({
  id: "int-approval-1",
  runId: "run-2",
  threadId: "thread-a",
  entryId: "refund-flow",
  workflowId: "refund-flow",
  kind: "approval",
  nodeId: "review",
  label: "Approve refund",
  key: "review",
  checkpointId: "cp-2",
  reason: "Check refund amount.",
  input: { order: "A-1001", amount: 80 },
  answerSchema: null,
  inputSchema: REFUND_SCHEMA,
  breakpoint: null,
  tool: null,
  decisions: ["approve", "reject", "edit"],
  status: "pending",
  createdAt: "2026-11-18T10:00:00.000Z",
  updatedAt: "2026-11-18T10:00:00.000Z",
  expiresAt: null,
  resolution: null,
  ...extra
});

type Seen = { method: string; url: string; body: string };

async function fixture(options: {
  item?: Record<string, unknown>;
  captureOff?: boolean;
  actor?: string;
  postStatus?: number;
  postBody?: unknown;
} = {}) {
  const dir = await mkdtemp(join(suiteRoot, "case-"));
  directories.push(dir);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_INTERRUPTS_SERVER", undefined);
  vi.stubEnv("OMEGA_INTERRUPTS_TOKEN_FILE", undefined);
  createProfile({ name: "active" });
  setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  const item = options.item ?? pendingToolInterrupt();
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = ownField(req, "method") ?? "";
      const url = ownField(req, "url") ?? "";
      const bodyText = Buffer.concat(chunks).toString("utf8");
      seen.push({ method, url, body: bodyText });
      const path = new URL(url, "http://localhost").pathname;
      if (method === "GET" && path === "/studio/v1/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ capabilities: options.captureOff ? ["content-lane-off"] : ["call-try"] }));
        return;
      }
      if (method === "GET" && path.startsWith("/studio/v1/interrupts/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(item));
        return;
      }
      if (method === "POST" && path.endsWith("/resolve")) {
        if (options.postStatus !== undefined) {
          res.writeHead(options.postStatus, { "content-type": "application/json" });
          res.end(JSON.stringify(options.postBody ?? { error: { code: "interrupt_already_resolved", message: "Already decided" } }));
          return;
        }
        const parsed = JSON.parse(bodyText) as { decision: string; edits?: Record<string, unknown>; reason?: string };
        const original = (item.input && typeof item.input === "object" && !Array.isArray(item.input)) ? item.input as Record<string, unknown> : {};
        const returnedEdits = parsed.edits === undefined ? undefined
          : options.captureOff
            ? Object.fromEntries(Object.entries(parsed.edits).map(([k, v]) => [k, JSON.stringify(original[k]) === JSON.stringify(v) ? v : EDITED_VALUE_WITHHELD]))
            : parsed.edits;
        const receiptEdits = parsed.edits === undefined ? undefined
          : options.captureOff
            ? Object.fromEntries(Object.entries(parsed.edits).filter(([k, v]) => JSON.stringify(original[k]) !== JSON.stringify(v)).map(([k]) => [k, EDITED_VALUE_WITHHELD]))
            : parsed.edits;
        const decided = {
          ...item,
          status: "resolved",
          resolution: {
            decision: parsed.decision,
            reason: parsed.reason ? (options.captureOff ? REVIEWER_NOTE_WITHHELD : parsed.reason) : null,
            answer: null,
            ...(returnedEdits === undefined ? {} : { edits: returnedEdits }),
            actor: options.actor ?? "local",
            resolvedAt: "2026-11-18T10:05:00.000Z",
            receiptId: "rcpt-edit-1"
          }
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          interrupt: decided,
          receipt: {
            id: "rcpt-edit-1",
            action: "interrupt.resolve",
            detail: {
              decision: parsed.decision,
              ...(receiptEdits === undefined ? {} : { edits: receiptEdits }),
              ...(options.captureOff && receiptEdits !== undefined ? { editsWithheld: true } : {}),
              ...(parsed.reason ? { reason: options.captureOff ? REVIEWER_NOTE_WITHHELD : parsed.reason } : {})
            }
          },
          run: { id: String(item.runId), status: "succeeded" }
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "interrupt_not_found" } }));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setProfileConnection(process.env, "active", { studioServer: url, tokenFile }, captureProfileRequester());
  const run = async (...args: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await interruptsCommand(args, { stdout: (t) => { stdout += t; }, stderr: (t) => { stderr += t; } });
    if (code !== 0) expect(stdout, "failure keeps stdout empty").toBe("");
    return { code, stdout, stderr };
  };
  return { dir, run, seen, item };
}

describe("omega interrupts resolve with edited arguments", () => {
  it("approves a tool interrupt with repeatable --edit flags, sending the merged Studio edits object and showing numeric edited values", async () => {
    const f = await fixture();
    const result = await f.run("resolve", "int-refund-1", "--approve", "--edit", "amount=25", "--edit", 'currency="EUR"');
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET /studio/v1/interrupts/int-refund-1",
      "POST /studio/v1/interrupts/int-refund-1/resolve"
    ]);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({
      decision: "approve",
      edits: { order: "A-1001", amount: 25, currency: "EUR" }
    });
    expect(result.stdout).toContain("approve with edits");
    expect(result.stdout).toContain("Input      {\"order\":\"A-1001\",\"amount\":80,\"currency\":\"USD\"} (as asked, before the edit)\n");
    expect(result.stdout).toContain("Runs with  order: A-1001\n");
    expect(result.stdout).toContain("           amount: 25 (edited; was 80)\n");
    expect(result.stdout).toContain("           currency: EUR (edited; was USD)\n");
    expect(result.stdout).not.toContain(REVIEWER_NOTE_WITHHELD);
  });

  it("supports --edits-file and --json output matching interrupts get for an approval step with inputSchema", async () => {
    const f = await fixture({ item: pendingApprovalInterrupt() });
    const editsFile = join(f.dir, "edits.json");
    await writeFile(editsFile, JSON.stringify({ amount: 42 }), "utf8");
    const result = await f.run("resolve", "int-approval-1", "--approve", "--edits-file", editsFile, "--json");
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({
      decision: "approve",
      edits: { order: "A-1001", amount: 42 }
    });
    const output = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(output.decision).toBe("approve with edits");
    expect(output.editedArguments).toEqual([
      { name: "order", edited: false, withheld: false, value: "A-1001" },
      { name: "amount", edited: true, withheld: false, value: 42, was: 80 }
    ]);
    expect(((output.interrupt as Record<string, unknown>).resolution as Record<string, unknown>).edits).toEqual({ order: "A-1001", amount: 42 });
    expect(result.stdout).not.toContain(REVIEWER_NOTE_WITHHELD);
  });

  it("accepts --edit without repeating --approve and echoes Studio's withheld label under content capture off", async () => {
    const f = await fixture({ captureOff: true });
    const textRes = await f.run("resolve", "int-refund-1", "--edit", "amount=25");
    expect(textRes.code, textRes.stderr).toBe(0);
    expect(textRes.stdout).toContain("approve with edits");
    expect(textRes.stdout).toContain(`amount: ${EDITED_VALUE_WITHHELD} (edited; was 80)\n`);
    expect(textRes.stdout).toContain("order: A-1001\n");
    expect(textRes.stdout).not.toContain(REVIEWER_NOTE_WITHHELD);

    const jsonRes = await f.run("resolve", "int-refund-1", "--approve", "--edit", "amount=25", "--json");
    expect(jsonRes.code, jsonRes.stderr).toBe(0);
    const out = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
    expect(out.decision).toBe("approve with edits");
    expect(out.editedArguments).toEqual([
      { name: "order", edited: false, withheld: false, value: "A-1001" },
      { name: "amount", edited: true, withheld: true, label: EDITED_VALUE_WITHHELD, was: 80 },
      { name: "currency", edited: false, withheld: false, value: "USD" }
    ]);
    expect(jsonRes.stdout).not.toContain(REVIEWER_NOTE_WITHHELD);
  });

  it("refuses bad JSON and malformed --edit options before any network request, naming problem and next step", async () => {
    const f = await fixture();
    const badFile = join(f.dir, "bad.json");
    await writeFile(badFile, "[1, 2, 3]", "utf8");
    const emptyFile = join(f.dir, "empty.json");
    await writeFile(emptyFile, "{}", "utf8");
    const cases: Array<[string[], RegExp]> = [
      [["resolve", "int-refund-1", "--approve", "--edit", "amount=not-json"], /invalid json.*amount/i],
      [["resolve", "int-refund-1", "--approve", "--edit", "amount="], /invalid json.*amount|empty/i],
      [["resolve", "int-refund-1", "--approve", "--edit", "amount"], /<name>=<json/i],
      [["resolve", "int-refund-1", "--approve", "--edit", "amount=1", "--edit", "amount=2"], /more than once|duplicate/i],
      [["resolve", "int-refund-1", "--reject", "--reason", "no", "--edit", "amount=25"], /--approve/i],
      [["resolve", "int-refund-1", "--approve", "--edits-file", badFile], /JSON object/i],
      [["resolve", "int-refund-1", "--approve", "--edits-file", emptyFile], /at least one/i]
    ];
    for (const [args, pattern] of cases) {
      const res = await f.run(...args);
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.stderr, args.join(" ")).toMatch(pattern);
    }
    expect(f.seen).toEqual([]);
  });

  it("refuses unknown arguments and schema violations before sending POST, naming problem and next step", async () => {
    const f = await fixture();
    const unknown = await f.run("resolve", "int-refund-1", "--approve", "--edit", "bogus=1");
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toMatch(/bogus/);
    expect(unknown.stderr).toMatch(/order|amount/);
    expect(unknown.stderr).toMatch(/omega interrupts get int-refund-1/);

    const badType = await f.run("resolve", "int-refund-1", "--approve", "--edit", 'amount="twenty"');
    expect(badType.code).toBe(2);
    expect(badType.stderr).toMatch(/amount/);
    expect(badType.stderr).toMatch(/omega interrupts get int-refund-1/);

    const outOfRange = await f.run("resolve", "int-refund-1", "--approve", "--edit", "amount=250");
    expect(outOfRange.code).toBe(2);
    expect(outOfRange.stderr).toMatch(/amount/);
    expect(outOfRange.stderr).toMatch(/100/);

    expect(f.seen.filter((s) => s.method === "POST")).toEqual([]);
  });

  it("refuses non-approval interrupts and already-decided interrupts before sending POST, naming problem and next step", async () => {
    const waitFix = await fixture({
      item: pendingToolInterrupt({ id: "int-wait-1", kind: "wait", tool: null, decisions: ["answer"] })
    });
    const waitRes = await waitFix.run("resolve", "int-wait-1", "--approve", "--edit", "amount=25");
    expect(waitRes.code).toBe(1);
    expect(waitRes.stderr).toMatch(/wait/i);
    expect(waitRes.stderr).toMatch(/omega interrupts get int-wait-1/);
    expect(waitFix.seen.filter((s) => s.method === "POST")).toEqual([]);

    const decidedFix = await fixture({
      item: pendingToolInterrupt({
        id: "int-done-1",
        status: "resolved",
        resolution: { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: "2026-11-18T10:05:00.000Z", receiptId: "rcpt-prev" }
      })
    });
    const decidedRes = await decidedFix.run("resolve", "int-done-1", "--approve", "--edit", "amount=25");
    expect(decidedRes.code).toBe(1);
    expect(decidedRes.stderr).toMatch(/already decided/i);
    expect(decidedRes.stderr).toMatch(/rcpt-prev/);
    expect(decidedRes.stderr).toMatch(/omega interrupts get int-done-1/);
    expect(decidedFix.seen.filter((s) => s.method === "POST")).toEqual([]);
  });
});

describe("omega interrupts resolve --edit on a tool whose schema has patterns", () => {
  const schema = {
    type: "object",
    properties: {
      code: { type: "string", pattern: "^[a-z]{2}[0-9]$" },
      slow: { type: "string", pattern: "^(a+)+$" },
      parts: { type: "array", items: { type: "object", properties: { size: { type: "integer", minimum: 1 } } } }
    },
    required: ["code"],
    additionalProperties: false
  };
  const item = (extra: object) => {
    const waiting = pendingToolInterrupt({ input: { code: "ab1" } });
    return { ...waiting, tool: { ...waiting.tool, inputSchema: { ...schema, ...extra } } };
  };
  const merge = (extra: object, patch: Record<string, unknown>) => validateAndMergeInterruptEdits("int-refund-1", item(extra), patch);

  it("leaves the patterns of an MCP server's tool to the server and checks the rest", () => {
    const server = { "x-omega-patterns": "server" };
    for (const patch of [{ code: "nope" }, { code: "nope", slow: `${"a".repeat(32)}b` }])
      expect(merge(server, patch)).toEqual(patch);
    expect(() => merge(server, { code: 1 })).toThrow(/ \$\.code must be/);
    expect(() => merge(server, { parts: [{ size: 0 }] })).toThrow(/ \$\.parts\[0\]\.size must be .*1/);
  });

  it("checks the patterns of any other tool", () => {
    expect(() => merge({}, { code: "nope" })).toThrow(/must match pattern/);
    expect(merge({}, { code: "cd2" })).toEqual({ code: "cd2" });
  });
});
