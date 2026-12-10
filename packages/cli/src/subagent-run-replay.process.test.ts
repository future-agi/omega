// Real processes end to end: `omega subagent run` in one process, `omega subagent replay <id>` in another.
// The default store is what the help shows (.omega/subagent-sessions.json), so no --store is passed.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readStoreFile } from "../../../scripts/lib/store-text.mjs";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
let dir: string;

function omegaEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.OMEGA_SUBAGENT_DEPTH;
  return env;
}

function omega(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 90_000,
    env: { ...omegaEnv(dir), NO_COLOR: "1" }
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe("omega subagent run then replay (separate processes, default store)", () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-replay-"));
    expect(existsSync(CLI), `build @omega/cli first: ${CLI}`).toBe(true);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("run records the session to .omega/subagent-sessions.json and replay finds it", async () => {
    const ran = omega(["subagent", "run", "--command", process.execPath, "--arg", "-e", "--arg", "process.stdin.on('data', d => process.stdout.write('ECHO:' + d))", "--task", "hello-subagent", "--json"]);
    expect(ran.status).toBe(0);
    const out = JSON.parse(ran.stdout) as { result: { status: string; stdout: string }; subagentSession: { id: string }; sessionStore: string };
    expect(out.result.status).toBe("succeeded");
    expect(out.result.stdout).toBe("ECHO:hello-subagent");
    expect(out.sessionStore).toBe(".omega/subagent-sessions.json");
    const store = path.join(dir, ".omega", "subagent-sessions.json");
    expect(existsSync(store)).toBe(true);
    expect(await readStoreFile(store)).toContain(out.subagentSession.id);

    const replayed = omega(["subagent", "replay", out.subagentSession.id, "--json"]);
    expect(replayed.status).toBe(0);
    expect(replayed.stderr).not.toContain("Unknown subagent session");
    const replay = JSON.parse(replayed.stdout) as { sessionId?: string; session?: { id: string } };
    expect(JSON.stringify(replay)).toContain(out.subagentSession.id);
    expect(JSON.stringify(replay)).toContain("ECHO:hello-subagent");
  }, 120_000);

  it("--no-record-session runs without saving, and creates no .omega directory", async () => {
    const other = await mkdtemp(path.join(tmpdir(), "omega-subagent-norecord-"));
    try {
      const run = spawnSync(process.execPath, [CLI, "subagent", "run", "--command", process.execPath, "--arg", "-e", "--arg", "1", "--task", "x", "--no-record-session", "--json"], {
        cwd: other, encoding: "utf8", timeout: 90_000, env: omegaEnv(other)
      });
      expect(run.status).toBe(0);
      expect(existsSync(path.join(other, ".omega"))).toBe(false);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  }, 120_000);
});
