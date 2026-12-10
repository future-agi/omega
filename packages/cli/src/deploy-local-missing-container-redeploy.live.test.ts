// The Deploy journey's missing-container recovery, through the built CLI (node dist/index.js) against a REAL Docker (run with
// OMEGA_LIVE_DOCKER=1 after pnpm --filter @omega/cli build; DOCKER_HOST or DOCKER_CONTEXT pick the daemon). HOME is a temp dir.
// The fixture is deployed managed (the default; the runtime image is rebuilt from this checkout), then: stop -> docker rm -f of the
// live container -> status names the missing container and prints a redeploy and a start -> start refuses (exit 3) -> the redeploy
// status printed, run word for word -> status says stopped, with a container -> the start status printed, confirmed with --yes ->
// status says running, health 200 -> teardown. The printed redeploy failed before the fix: "Managed cutover needs reconciliation".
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
const NAME = "s6", PREFIX = "s6walk";

interface Result { readonly code: number | null; readonly stdout: string; readonly stderr: string }
function run(file: string, args: readonly string[], cwd: string, home: string, timeout = 120_000): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    ...(process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST }),
    ...(process.env.DOCKER_CONTEXT === undefined ? {} : { DOCKER_CONTEXT: process.env.DOCKER_CONTEXT }) };
  return new Promise((done) => {
    execFile(file, args, { cwd, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr }));
  });
}
const omega = (args: readonly string[], cwd: string, home: string, timeout?: number) =>
  run(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME, "--prefix", PREFIX], cwd, home, timeout);
/** A command the CLI printed, run word for word: it starts with "omega deploy" and holds only plain words (no quoting). */
function printed(command: string, cwd: string, home: string, extra: readonly string[] = [], timeout?: number): Promise<Result> {
  const words = command.split(" ");
  expect(words.slice(0, 2)).toEqual(["omega", "deploy"]);
  return run(process.execPath, [CLI, ...words.slice(1), ...extra], cwd, home, timeout);
}
const text = (result: Result) => `exit ${result.code}\n${result.stdout}\n${result.stderr}`;

describe.runIf(LIVE && existsSync(CLI))("a stopped local deployment whose container was removed by hand comes back with the commands status prints", () => {
  let scratch: string, project: string, home: string;
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "omega-live-missing-redeploy-"));
    project = path.join(scratch, "project"); home = path.join(scratch, "home");
    await cp(FIXTURE, project, { recursive: true });
  }, 60_000);
  afterAll(async () => {
    if (project !== undefined) await omega(["teardown", "--yes"], project, home).catch(() => undefined);
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  }, 300_000);

  it("S6: stop, docker rm, status, start (exit 3), the printed redeploy, status stopped, the printed start, status running", async () => {
    const deployed = await omega(["--rebuild-runtime"], project, home, 1_100_000);
    expect(deployed.code, text(deployed)).toBe(0);

    const stop = await omega(["stop", "--yes"], project, home);
    expect(stop.code, text(stop)).toBe(0);
    const container = `${PREFIX}-${NAME}-r1`;
    const removed = await run("docker", ["rm", "-f", container], project, home);
    expect(removed.code, text(removed)).toBe(0);

    const missing = await omega(["status"], project, home);
    const headline = missing.stdout.split("\n")[0] ?? "";
    console.log(`[status, container removed] exit ${missing.code}: ${headline}`);
    expect(headline, text(missing)).toContain("but its container is missing; redeploy with: ");
    const commands = /redeploy with: (.+?) \(it comes back stopped; then start it with: (.+?)(?:, which asks for --yes to clear this stop)?\)$/u.exec(headline);
    expect(commands, headline).not.toBeNull();
    const [, redeploy, start] = commands!;

    const refused = await omega(["start", "--yes"], project, home);
    expect(refused.code, text(refused)).toBe(3);

    // The redeploy exactly as status printed it (with --json, as the journey runs it).
    const again = await printed(redeploy!, project, home, ["--json"], 1_100_000);
    console.log(`[printed redeploy] exit ${again.code}: ${again.stderr.trim().split("\n").at(-1) ?? ""}`);
    expect(again.code, text(again)).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ name: NAME, revision: 2 });

    const stopped = await omega(["status"], project, home);
    const stoppedHeadline = stopped.stdout.split("\n")[0] ?? "";
    console.log(`[status after redeploy] exit ${stopped.code}: ${stoppedHeadline}`);
    expect(stoppedHeadline, text(stopped)).toMatch(new RegExp(`^${NAME}: stopped at \\S+ \\(new runs refused\\); start it with: `, "u"));
    expect(stopped.stdout).not.toContain("is missing");
    const listed = await run("docker", ["ps", "--filter", `name=^${PREFIX}-${NAME}-r2$`, "--format", "{{.Names}}"], project, home);
    expect(listed.stdout.trim(), text(listed)).toBe(`${PREFIX}-${NAME}-r2`);

    const started = await printed(start!, project, home, ["--yes"]);
    console.log(`[printed start --yes] exit ${started.code}: ${started.stdout.trim().split("\n")[0]}`);
    expect(started.code, text(started)).toBe(0);

    const running = await omega(["status"], project, home);
    console.log(`[status after start] exit ${running.code}: ${running.stdout.split("\n")[0]}`);
    expect(running.stdout.split("\n")[0], text(running)).toBe(`${NAME}: revision 2 running, health 200 ok`);
    expect(running.code).toBe(0);
  }, 3_000_000);
});
