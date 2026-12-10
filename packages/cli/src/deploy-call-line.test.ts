// A first local deploy's Next steps carry one line that calls the deployed agent and prints its answer: an `omega runs create
// --wait` on the deployment's URL with its token file, naming the project's agent entry (an `omega init` project's default entry is
// its workflow, which pauses at its approval). The deployer is a synthetic seam; the deployment is a local stand-in Studio server
// that answers the run start and the join as Studio does. Nothing here talks to Docker.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callLineEntry, deployCommand } from "./deploy-command.js";
import { nextStepLines } from "./deploy-release.js";
import { runsCommand } from "./runs-command.js";

const seam = vi.hoisted(() => ({ deploy: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  deployLocalDocker: seam.deploy, revisionNamesProvenHere: seam.proven
}));

const NAME = "demo";
const TOKEN = "Tk3_-" + "q".repeat(38);
const at = "2026-01-01T00:00:00Z";
let base = "";
const servers: Server[] = [];

/** The two files `omega init` writes that a deploy serves: its workflow (the default entry) and its agent. */
function initProject(): string {
  const dir = path.join(base, "demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "omega.workflow.json"), "{}");
  writeFileSync(path.join(dir, "omega.agent.json"), JSON.stringify({ id: "demo", name: "Demo", model: "echo", instructions: "Hi." }));
  return dir;
}

/** A stand-in for the deployment: it answers a run start and its join, the agent's answer being `Echo: <input>`. */
async function deployment(): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  let input: unknown = null;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401, { "content-type": "application/json" }); res.end("{}"); return; }
      const view = (status: string, output: unknown) => ({ id: "run-1", workflowId: "agent", status, createdAt: at, updatedAt: at, traceId: "t",
        startedAt: at, endedAt: status === "running" ? null : at, output, supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "agent" });
      if (req.method === "POST") input = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: unknown }).input;
      res.writeHead(req.method === "POST" ? 202 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "POST" ? view("running", null) : view("succeeded", `Echo: ${String(input)}`)));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-deploy-call-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
  vi.stubEnv("OMEGA_HOME", path.join(base, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  rmSync(base, { recursive: true, force: true });
});

describe("the first local deploy's call line", () => {
  it("names the agent entry, runs as printed and prints the agent's answer as plain text", async () => {
    const dir = initProject();
    const { url, seen } = await deployment();
    const tokenFile = path.join(dir, ".omega", "deploy", "local", NAME, "token");
    mkdirSync(path.dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    seam.deploy.mockResolvedValue({ name: NAME, revision: 1, previousRevision: null, url, tokenFile, studioUrl: `${url}/`,
      container: "omega-deploy-demo-r1", image: "omega-deploy-demo:r1", volume: "omega-deploy-demo-data",
      entries: [{ id: "workflow", status: "ready", error: null }, { id: "agent", status: "ready", error: null }],
      bundle: { files: 4, sha256: "0".repeat(64), excluded: [] } });
    const out: string[] = [], err: string[] = [];
    expect(await deployCommand(["--local-docker", "--project", dir, "--name", NAME], { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} })).toBe(0);
    // Agents QC step 8 ("`omega deploy --local-docker` on a default `omega init` project prints dense wrapped output and a sandbox
    // warning"): the call line has its own "Call it" heading before the Next steps, which start with the run list; the health check
    // is on the docs page (RED: deploy-init-summary.test.ts). The token itself is not printed.
    const steps = out.slice(out.indexOf("  Call it"));
    const call = steps.find((line) => line.startsWith("    omega runs create "));
    expect(call).toBe(`    omega runs create --entry agent --input '"Hello"' --wait --server ${url} --token-file ${tokenFile}`);
    expect(steps[1]).toBe(call);
    expect(steps[3]).toBe(`    omega runs list --server ${url} --token-file ${tokenFile}`);
    expect(out.join("\n")).not.toContain(TOKEN);
    // Run as printed: a POSIX shell splits the line into the words omega gets.
    const words = execFileSync("sh", ["-c", `set -- ${call!.trim()}; printf '%s\\n' "$@"`], { encoding: "utf8" }).split("\n").filter((word) => word !== "");
    expect(words.slice(0, 3)).toEqual(["omega", "runs", "create"]);
    let printed = "", errors = "";
    const code = await runsCommand(words.slice(2), { stdout: (text) => { printed += text; }, stderr: (text) => { errors += text; } });
    expect({ code, printed, errors }).toEqual({ code: 0, printed: "Echo: Hello\n", errors: "" });
    expect(seen).toEqual(["POST /studio/v1/runs", "GET /studio/v1/runs/run-1/join"]);
  });

  it("names the first agent entry served ready, and none when the project has no agent entry", () => {
    const served = [{ id: "workflow", status: "ready", error: null }, { id: "agent", status: "ready", error: null }];
    expect(callLineEntry([{ id: "workflow", kind: "workflow" }, { id: "agent", kind: "agent" }], served)).toEqual({ entry: "agent" });
    expect(callLineEntry([{ id: "workflow", kind: "workflow" }], served)).toBeUndefined();
    const two = [{ id: "a", status: "ready", error: null }, { id: "b", status: "ready", error: null }];
    expect(callLineEntry([{ id: "b", kind: "agent" }, { id: "a", kind: "agent" }], two)).toEqual({ entry: "b" });
    expect(callLineEntry([{ id: "agent", kind: "agent" }], [{ id: "agent", status: "error", error: "boom" }])).toBeUndefined();
    // Without an agent entry the Next steps keep their three lines.
    expect(nextStepLines({ name: NAME, url: "http://127.0.0.1:1", tokenFile: "/t/token" }).map((line) => line.trim().split(" ")[0]))
      .toEqual(["Next", "printf", "omega", "omega"]);
    // A token path with a space is quoted for the shell, as on the health line.
    expect(nextStepLines({ name: NAME, url: "http://127.0.0.1:1", tokenFile: "/t/a b/token" }, {}, { entry: "agent" })[2])
      .toBe(`    omega runs create --entry agent --input '"Hello"' --wait --server http://127.0.0.1:1 --token-file '/t/a b/token'`);
  });
});
