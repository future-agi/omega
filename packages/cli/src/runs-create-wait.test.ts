// `omega runs create --wait`: one command that starts a run on a Studio server (such as a local Docker deployment), waits for it
// and prints the answer as plain text. The server is a local stand-in that answers the start and the join as Studio does.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-wait-token-0123456789abcdef";
const at = "2026-01-01T00:00:00Z";
const view = (status: string, output: unknown, extra: object = {}) => ({ id: "run-new", workflowId: "agent", status, createdAt: at, updatedAt: at,
  traceId: "trace", startedAt: at, endedAt: status === "running" ? null : at, output, supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "agent", ...extra });
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(joined: unknown, joinStatus = 200) {
  const root = fileURLToPath(new URL("../../../.omega/runs-create-wait/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const seen: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      const ok = req.headers.authorization === `Bearer ${token}`;
      res.writeHead(!ok ? 401 : req.method === "POST" ? 202 : joinStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(!ok ? { error: { code: "unauthorized" } } : req.method === "POST" ? view("running", null) : joined));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (...args: string[]) => {
    let out = "", err = "";
    const code = await runsCommand(["create", ...args, "--server", url, "--token-file", tokenFile], { stdout: (text) => { out += text; }, stderr: (text) => { err += text; } });
    return { code, out, err };
  };
  return { url, tokenFile, seen, run };
}

describe("omega runs create --wait", () => {
  it("starts the run, waits for it and prints its answer as plain text", async () => {
    const f = await fixture(view("succeeded", "Echo: Hello"));
    const result = await f.run("--entry", "agent", "--input", '"Hello"', "--wait");
    expect(result).toEqual({ code: 0, out: "Echo: Hello\n", err: "" });
    expect(f.seen).toEqual(["POST /studio/v1/runs", "GET /studio/v1/runs/run-new/join"]);
  });
  it("prints an answer that is not a string as JSON, and keeps an answer's line breaks", async () => {
    expect((await (await fixture(view("succeeded", { total: 3 }))).run("--entry", "agent", "--wait")).out).toBe('{"total":3}\n');
    expect((await (await fixture(view("succeeded", "one\ntwo"))).run("--entry", "agent", "--wait")).out).toBe("one\ntwo\n");
  });
  it("a run that waits for an approval prints its status and the command that reads it, and exits 1", async () => {
    const f = await fixture(view("waiting", null));
    const result = await f.run("--entry", "workflow", "--wait");
    expect(result.code).toBe(1); expect(result.out).toBe("");
    expect(result.err).toBe(`run-new  waiting\nThe run is waiting for a person (such as an approval) and has no answer to print. Read it with: omega runs get run-new --server ${f.url} --token-file ${f.tokenFile}\n`);
  });
  it("a failed run prints its status and error and exits 1; --json prints the joined run", async () => {
    const failed = view("failed", null, { steps: [{ nodeId: "agent", kind: "agent", status: "failed", error: "model unreachable" }] });
    const result = await (await fixture(failed)).run("--entry", "agent", "--wait");
    expect(result.code).toBe(1); expect(result.err).toContain("run-new  failed\n"); expect(result.err).toContain("error: model unreachable\n");
    const json = await (await fixture(view("succeeded", "Echo: Hello"))).run("--entry", "agent", "--wait", "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ run: { id: "run-new", status: "succeeded", output: "Echo: Hello" } });
  });
  it("a join that fails names the started run and the command that reads it, and exits 1", async () => {
    const f = await fixture({ error: { code: "bad_gateway" } }, 502);
    const result = await f.run("--entry", "agent", "--wait");
    expect(result.code).toBe(1); expect(result.out).toBe("");
    expect(result.err).toMatch(/^Run run-new started; waiting for its answer failed \(.+\)\. It goes on on the server; read it with: omega runs get run-new --server /);
    expect(result.err).toContain(`--token-file ${f.tokenFile}\n`);
  });
  it("--timeout goes with --wait, and is checked before any request", async () => {
    const f = await fixture(view("succeeded", "x"));
    const result = await f.run("--entry", "agent", "--timeout", "5");
    expect(result.code).toBe(2); expect(result.err).toContain("--timeout goes with --wait");
    expect(f.seen).toEqual([]);
  });
});
