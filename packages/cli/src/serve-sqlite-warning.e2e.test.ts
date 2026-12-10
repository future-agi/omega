// One `omega serve` run, as a user starts it: the built CLI in its own process, on agent-server's serve fixture, with
// one run of the greet entry so Studio's worker process opens its SQLite store. Node 22 prints "ExperimentalWarning:
// SQLite is an experimental feature" the first time a process loads node:sqlite; the CLI drops that one warning in its
// own process, and the Studio worker it forks drops it the same way. The stderr of the whole run holds no such line.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

describe("omega serve's stderr", () => {
  it("holds no SQLite ExperimentalWarning across one serve run that runs an entry", { timeout: 120_000 }, async () => {
    if (!existsSync(CLI)) throw new Error("SETUP_FAILURE: build @omega/cli (pnpm build) for this tree first");
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-sqlite-warning-")); dirs.push(dir);
    const tokenFile = path.join(dir, "token");
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, OMEGA_HOME: path.join(dir, ".omega-home"), NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1" };
    delete env.OMEGA_SERVE_TOKEN; delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, [CLI, "serve", "--project", FIXTURE, "--port", String(port), "--store", path.join(dir, "serve.sqlite"), "--token-file", tokenFile, "--create-token-file"],
      { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    let done = false;
    void exited.then(() => { done = true; });
    try {
      for (let attempt = 0; attempt < 900 && !done && !/\n {2}Try {5}.*\n/u.test(stdout); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stdout, `${stdout}\n${stderr}`).toContain(`Ready: omega serve answers on ${base}`);
      const token = readFileSync(tokenFile, "utf8").trim();
      const run = await fetch(`${base}/studio/v1/runs`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ entry: "greet", input: "Lin" })
      });
      expect(run.status).toBe(200);
      expect(JSON.stringify(await run.json())).toContain("Hello, Lin");
    } finally {
      if (!done) child.kill("SIGTERM");
      await exited;
    }
    expect(stdout).toContain("omega serve: stopped");
    expect(stderr).not.toMatch(/ExperimentalWarning: SQLite/u);
    expect(stderr).not.toContain("node --trace-warnings");
  });
});
