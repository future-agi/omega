// A real parent→child chain in separate processes: the parent `omega subagent run` starts `omega subagent run` as its child,
// passing the child's flags with --arg. The child is refused at depth, and the parent's own output names the refusal.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
let dir: string;

function omega(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  delete env.OMEGA_SUBAGENT_DEPTH;
  // Like a real user: no store key in the environment, so parent, child and list all use the key file under HOME.
  delete env.OMEGA_STORE_KEY;
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", timeout: 120_000, env });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe("omega subagent run → omega subagent run (separate processes)", () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-chain-"));
    expect(existsSync(CLI), `build @omega/cli first: ${CLI}`).toBe(true);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("--arg --max-depth --arg 1 reaches the child, which is refused at depth 2, and the parent says so", () => {
    const parent = omega([
      "subagent", "run", "--command", process.execPath,
      "--arg", CLI, "--arg", "subagent", "--arg", "run", "--arg", "--max-depth", "--arg", "1",
      "--arg", "--command", "--arg", process.execPath, "--arg", "--task", "--arg", "inner",
      "--arg", "--store", "--arg", path.join(dir, "child.json"),
      "--task", "outer", "--store", path.join(dir, "parent.json")
    ]);
    expect(parent.status, parent.stdout + parent.stderr).toBe(1);
    expect(parent.stdout).not.toContain("takes a positive whole number");
    expect(parent.stdout).toContain("Status: failed (subagent_depth_limit)");
    expect(parent.stdout).toContain("Child subagent refused: subagent_depth_limit");
    const list = omega(["subagent", "list", "--store", path.join(dir, "child.json"), "--json"]);
    expect(list.status, list.stdout + list.stderr).toBe(0);
    expect(JSON.parse(list.stdout)).toMatchObject([{ status: "failed", code: "subagent_depth_limit" }]);
  }, 120_000);
});
