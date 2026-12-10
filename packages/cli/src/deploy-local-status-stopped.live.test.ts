// `omega deploy status --local-docker` after a REAL stop, through the built CLI (node dist/index.js) against a REAL Docker (run with
// OMEGA_LIVE_DOCKER=1 after pnpm --filter @omega/cli build; DOCKER_HOST or DOCKER_CONTEXT pick the daemon). HOME is a temp dir.
// The fixture is deployed managed (the default; the runtime image is rebuilt from this checkout), then:
// status (running) -> stop -> status (stopped: the text says so, with the same time --json's record.stopped carries, and never
// "running, health 200 ok") -> start -> status (running again) -> teardown. A managed stop pauses the deployment inside its boot, so the
// container keeps running and /health still answers 200: before the fix the text headline read only those and said running.
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "ux", PREFIX = "ststatus";

interface Result { readonly code: number | null; readonly stdout: string; readonly stderr: string }
function omega(args: readonly string[], cwd: string, home: string, timeout = 120_000): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    ...(process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST }),
    ...(process.env.DOCKER_CONTEXT === undefined ? {} : { DOCKER_CONTEXT: process.env.DOCKER_CONTEXT }) };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME, "--prefix", PREFIX], { cwd, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr }));
  });
}

describe.runIf(LIVE && existsSync(CLI))("omega deploy status --local-docker after a real stop, through the built CLI and a real Docker", () => {
  let scratch: string, project: string, home: string;
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "omega-live-status-stopped-"));
    project = path.join(scratch, "project"); home = path.join(scratch, "home");
    await cp(FIXTURE, project, { recursive: true });
  }, 60_000);
  afterAll(async () => {
    if (project !== undefined) await omega(["teardown", "--yes"], project, home).catch(() => undefined);
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  }, 300_000);

  it("says running, then stopped at the time --json records (never running, health 200 ok), then running again after start", async () => {
    const deployed = await omega(["--rebuild-runtime"], project, home, 1_100_000);
    expect(deployed.code, `${deployed.stdout}\n${deployed.stderr}`).toBe(0);
    const status = async (label: string) => {
      const text = await omega(["status"], project, home), json = await omega(["status", "--json"], project, home);
      console.log(`[${label}] exit ${text.code}: ${text.stdout.split("\n")[0]}`);
      return { text, json: JSON.parse(json.stdout) as { record: { stopped?: { at: string } | null } }, jsonCode: json.code };
    };

    const before = await status("before stop");
    expect(before.text.stdout.split("\n")[0]).toBe(`${NAME}: revision 1 running, health 200 ok`);
    expect(before.text.code).toBe(0);
    expect(before.json.record.stopped ?? null).toBeNull();

    const stop = await omega(["stop", "--yes"], project, home);
    console.log(`[stop] exit ${stop.code}: ${stop.stdout.trim().split("\n")[0]}`);
    expect(stop.code, `${stop.stdout}\n${stop.stderr}`).toBe(0);
    const stopped = await status("after stop");
    const at = stopped.json.record.stopped?.at;
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(stopped.text.stdout.split("\n")[0])
      .toBe(`${NAME}: stopped at ${new Date(at!).toISOString()} (new runs refused); start it with: omega deploy start --local-docker --name ${NAME} --prefix ${PREFIX}`);
    expect(stopped.text.stdout).not.toMatch(/running, health 200 ok/);
    expect(stopped.text.code).toBe(1);
    expect(stopped.jsonCode).toBe(1);

    // A start of a deployment omega deploy itself stopped (a plain stop) names the stop on stderr and needs no --yes.
    const start = await omega(["start"], project, home);
    console.log(`[start] exit ${start.code}: ${start.stdout.trim().split("\n")[0]}`);
    expect(start.code, `${start.stdout}\n${start.stderr}`).toBe(0);
    expect(start.stderr).toContain(`stopped at ${new Date(at!).toISOString()} by omega deploy`);
    const after = await status("after start");
    expect(after.text.stdout.split("\n")[0]).toBe(`${NAME}: revision 1 running, health 200 ok`);
    expect(after.text.code).toBe(0);
    expect(after.json.record.stopped ?? null).toBeNull();
  }, 1_500_000);
});
