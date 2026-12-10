import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// The run-deadline call cap and effort step-down are not in this release, so `agent-harness run` refuses their
// flags as unknown flags. `--deadline-sec` and `--no-deadline-finish-nudge` stay (the controls below).
const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const HOME = mkdtempSync(join(tmpdir(), "ah-cli-deadline-home-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

function runCli(args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME, TMPDIR: tmpdir() };
  // Async spawn: a blocking spawnSync starves vitest's worker RPC.
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], { cwd: PACKAGE_ROOT, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
  });
}

describe("RED: agent-harness run refuses the removed deadline flags as unknown flags", () => {
  it.each(["--no-deadline-call-cap", "--deadline-call-cap", "--no-deadline-effort-step-down", "--deadline-effort-step-down"])(
    "RED-CLI: refuses %s as an unknown flag with exit 2",
    async (flag) => {
      const r = await runCli(["run", "x", "--model", "echo", "--deadline-sec", "600", flag]);
      expect({ status: r.status, refused: r.stderr.includes(`unknown flag ${flag}`) }, r.stderr).toEqual({ status: 2, refused: true });
    },
    180_000
  );
});

describe("CONTROL: agent-harness run keeps --deadline-sec and --no-deadline-finish-nudge", () => {
  it("CONTROL-CLI: --deadline-sec and --no-deadline-finish-nudge parse and the run exits 0", async () => {
    const r = await runCli(["run", "x", "--model", "echo", "--deadline-sec", "600", "--no-deadline-finish-nudge"]);
    expect(r.status, r.stderr).toBe(0);
    const orphan = await runCli(["run", "x", "--model", "echo", "--no-deadline-finish-nudge"]);
    expect(orphan.status).toBe(2);
    expect(orphan.stderr).toContain("--no-deadline-finish-nudge needs --deadline-sec");
  }, 180_000);
});
