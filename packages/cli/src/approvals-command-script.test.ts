import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { approvalsCommand } from "./approvals-command.js";

const SHA = "a".repeat(64);
const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "approvals-script-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const scriptRecord = (extra: Record<string, unknown> = {}, subject: Record<string, unknown> = {}) => ({
  schema: "omega.approval/v1", id: "osa-abcdefghijklmnop", runId: "chat-session-1", kind: "orchestration-script", source: "chat",
  title: "Run the orchestration script (sha256 aaaaaaaaaaaa)", detail: "A chat session waits for this script; a deny does not run it.", risk: "high",
  subject: { label: "Orchestration script · 21 bytes · 2 lines", bytes: 21, lines: 2, text: "const a = 1;\nrun(a);", name: "plan.js", script: { sha256: SHA, bytes: 21, lines: 2 }, ...subject },
  subjectSha256: SHA, allowed: ["approve", "deny"], onDeny: "stop_run", whoMayDecide: { roles: ["runs:update"] }, status: "pending",
  times: { requestedAt: "2026-11-30T10:00:00.000Z", expiresAt: "2026-11-30T10:10:00.000Z" }, ...extra
});

async function fixture(handler: (method: string, path: string, body: string) => unknown) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir); vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, "script-fixture-token-0123456789", { mode: 0o600 });
  const seen: { method: string; path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = req.method ?? "", path = new URL(req.url ?? "/", "http://localhost").pathname, body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method, path, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(handler(method, path, body)));
    });
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("OMEGA_APPROVALS_SERVER", url); vi.stubEnv("OMEGA_APPROVALS_TOKEN_FILE", tokenFile);
  const run = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await approvalsCommand(args, { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } });
    return { code, stdout, stderr };
  };
  return { run, seen };
}

describe("omega approvals: a chat script approval", () => {
  it("list shows the waiting script record with its kind and title", async () => {
    const f = await fixture(() => ({ approvals: [scriptRecord()], pending: 1 }));
    const result = await f.run("list");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("osa-abcdefghijklmnop");
    expect(result.stdout).toContain("orchestration-script");
    expect(result.stdout).toContain("sha256 aaaaaaaaaaaa");
    expect(result.stdout).toContain("1 pending on the server");
  });

  it("get shows the label, bytes, lines, name and the masked text as plain text", async () => {
    const f = await fixture(() => scriptRecord());
    const result = await f.run("get", "osa-abcdefghijklmnop");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Orchestration script · 21 bytes · 2 lines");
    expect(result.stdout).toMatch(/Bytes\s+21/);
    expect(result.stdout).toMatch(/Lines\s+2/);
    expect(result.stdout).toMatch(/Name\s+plan\.js/);
    expect(result.stdout).toContain("| const a = 1;");
    expect(result.stdout).toContain("| run(a);");
    expect(result.stdout).toContain("Allowed    approve, deny");
    expect(result.stdout).not.toContain("Approve offered");
    expect(result.stdout).toContain(SHA);
  });

  it("get says Approve offered: no when allowed lacks approve, and a withheld text is not shown", async () => {
    const f = await fixture(() => scriptRecord({ allowed: ["deny"] }, { text: undefined, textWithheld: "too_large" }));
    const result = await f.run("get", "osa-abcdefghijklmnop");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Approve offered: no");
    expect(result.stdout).toContain("not shown (too_large)");
    expect(result.stdout).not.toContain("| ");
  });

  it("get prints control characters in the text as plain, printable text", async () => {
    const f = await fixture(() => scriptRecord({}, { text: "a\u001b[31mred\u001b[0m\u0007" }));
    const result = await f.run("get", "osa-abcdefghijklmnop");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("\u001b");
    expect(result.stdout).not.toContain("\u0007");
  });

  it("decide --approve reads the record, then posts the approve with the record's sha256", async () => {
    const f = await fixture((method) => method === "POST"
      ? { approval: scriptRecord({ status: "resolved", resolution: { decision: "approve", actor: { kind: "user", display: "Ada", id: "u1" }, surface: "console" } }) }
      : scriptRecord());
    const result = await f.run("decide", "osa-abcdefghijklmnop", "--approve");
    expect(result.code, result.stderr).toBe(0);
    const post = f.seen.find((request) => request.method === "POST")!;
    expect(post.path).toBe("/studio/v1/approvals/osa-abcdefghijklmnop/decide");
    expect(JSON.parse(post.body)).toEqual({ decision: "approve", subjectSha256: SHA });
    expect(result.stdout).toContain("Approved by Ada");
  });
});
