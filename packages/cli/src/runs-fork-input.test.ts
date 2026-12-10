import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";
import { ownField } from "./own-fields.js";

// `omega runs fork --input` takes the fork's patch (POST /runs/{id}/fork's `patch`), not a new run input. A person who
// passes the new input itself, as `omega runs create --input` takes it, is told in words what to enter instead: the
// operation that replaces the input step's whole output. That operation is sent as it is. Loopback fixture; the wire
// shapes follow packages/studio/src/fork/routes.ts.
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-fork-input-token-0123456789";
const forked = { run: { id: "run-2", status: "running", threadId: "thread-1" }, plan: { kind: "fork", checkpointId: "cp-1", step: 1 } };
const REPLACE_INPUT = [{ nodeId: "input", op: "replace", path: "", value: "Where is order 43?" }];

afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
}
async function fixture() {
  const root = fileURLToPath(new URL("../../../.omega/runs-fork-input/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: { method: string; path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: ownField(req, "method") ?? "", path: ownField(req, "url") ?? "", body: Buffer.concat(chunks).toString("utf8") });
      json(res, 202, forked);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  return { seen, invoke, remote: (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]) };
}

describe("omega runs fork --input: a changed input", () => {
  it("a plain JSON value is refused before anything is sent, with the patch that changes the input to enter instead", async () => {
    const f = await fixture();
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-1", "--input", JSON.stringify("Where is order 43?"));
    expect(r.code).toBe(2);
    expect(f.seen).toEqual([]);
    const said = r.err.replace(/\s+/g, " ");
    // It says what --input is, and gives the operation that replaces the input step's whole output, ready to copy.
    expect(said).toContain("--input is the fork's patch");
    expect(said).toContain(`--input '[{"nodeId": "input", "op": "replace", "path": "", "value": <new input>}]'`);
    expect(said).toContain("omega runs checkpoints");
    expect(said).not.toMatch(/\b(will|soon|yet|until|never|always|now|unchanged)\b/i);
  });

  it("an object that is not a patch gets the same words", async () => {
    const f = await fixture();
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-1", "--input", JSON.stringify({ question: "Where is order 43?" }));
    expect(r.code).toBe(2);
    expect(f.seen).toEqual([]);
    expect(r.err.replace(/\s+/g, " ")).toContain(`"op": "replace", "path": ""`);
  });

  it("the operation that replaces the input step's output is sent as the fork's patch", async () => {
    const f = await fixture();
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-1", "--input", JSON.stringify(REPLACE_INPUT));
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ checkpointId: "cp-1", patch: REPLACE_INPUT });
    expect(r.text).toContain("forked run-2  running");
  });
});
