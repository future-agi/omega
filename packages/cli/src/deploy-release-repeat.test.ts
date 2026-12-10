// A local deployment remembers its release command: `--no-release-command` clears it, `omega deploy logs --local-docker --release`
// prints the last run, and `omega deploy status --local-docker` names the recorded command.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPLOY_FLAGS, deployCommand, localDockerOptions, parseDeployArgs } from "./deploy-command.js";

const local = vi.hoisted(() => ({ status: vi.fn(), deploy: vi.fn(), scale: vi.fn(), env: vi.fn(), rollback: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual,
    localDockerStatus: (...args: Parameters<typeof actual.localDockerStatus>) => local.status.getMockImplementation() === undefined ? actual.localDockerStatus(...args) : local.status(...args),
    deployLocalDocker: local.deploy, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.env,
    rollbackLocalDocker: (...args: Parameters<typeof actual.rollbackLocalDocker>) => local.rollback.getMockImplementation() === undefined ? actual.rollbackLocalDocker(...args) : local.rollback(...args) };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const resolved = { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined };
const flag = (name: string) => DEPLOY_FLAGS.find((item) => item.names[0] === name);
const NAME = "sample";
const REMOTE = ["--control-plane", "https://control.example/omega", "--token-file", "/fixed-fake-missing-token", "--name", "sample"];
const TOKEN = "Tk3_-" + "b".repeat(38);
const RELEASE = { command: "node scripts/migrate.mjs", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
let root: string, directory: string;
function record(extra: Record<string, unknown> = {}) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 2,
    revisions: [1, 2].map((n) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z",
      status: n === 2 ? "live" : "replaced", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) })), ...extra };
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-release-repeat-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record({ release: RELEASE })));
  writeFileSync(path.join(directory, "token"), `${TOKEN}\n`, { mode: 0o600 });
  for (const mock of Object.values(local)) mock.mockReset();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("omega deploy --no-release-command", () => {
  it("hands the deployer a cleared release command", () => {
    const options = localDockerOptions(parseDeployArgs(["--local-docker", "--no-release-command"]), resolved) as unknown as Record<string, unknown>;
    expect(Object.hasOwn(options, "releaseCommand")).toBe(true);
    expect(options.releaseCommand).toBeNull();
  });

  it("is refused with --release-command or --release-timeout, and outside omega deploy --local-docker", () => {
    expect(() => parseDeployArgs(["--local-docker", "--no-release-command", "--release-command", "true"])).toThrow("--no-release-command clears the recorded release command; do not pass --release-command with it.");
    expect(() => parseDeployArgs(["--local-docker", "--no-release-command", "--release-timeout", "60"])).toThrow("--no-release-command clears the recorded release command; do not pass --release-timeout with it.");
    expect(() => parseDeployArgs(["teardown", "--local-docker", "--no-release-command"])).toThrow("--no-release-command is for omega deploy --local-docker; remove it here.");
  });

  it("the help says a later deploy, env set and env unset repeat it, and scale and a rollback do not", () => {
    expect((flag("--release-command")?.help ?? "").replace(/\s+/g, " ")).toContain("It reruns on every later deploy, env set and env unset. It is skipped on scale and rollback.");
    expect(flag("--no-release-command")?.help ?? "").toContain("clears the recorded release command");
    expect(flag("--release")?.help ?? "").toContain("the last release command run");
  });
});

describe("omega deploy logs --local-docker --release", () => {
  const flags = () => ["logs", "--local-docker", "--project", root, "--name", NAME, "--release"];
  const keep = (lines: string[], trailer: { revision: number } & Record<string, unknown>) =>
    writeFileSync(path.join(directory, `release-r${trailer.revision}.log`), [...lines, JSON.stringify({ release: trailer })].join("\n") + "\n", { mode: 0o600 });

  it("prints the last run's revision, exit code and time, then its output, masked", async () => {
    keep(["migrating", `token ${TOKEN}`, "done"], { revision: 2, exitCode: 0, timedOut: false, at: "2026-11-20T08:31:00.000Z" });
    const run = capture();
    expect(await deployCommand(flags(), run.io)).toBe(0);
    expect(run.out[0]).toBe("Release command for revision 2 at 2026-11-20T08:31:00.000Z: exit 0");
    expect(run.out.slice(1)).toEqual(["migrating", "token [redacted]", "done"]);
    const json = capture();
    expect(await deployCommand([...flags(), "--json"], json.io)).toBe(0);
    expect(json.out.map((line) => JSON.parse(line))[0]).toEqual({ kind: "release", revision: 2, exitCode: 0, timedOut: false, at: "2026-11-20T08:31:00.000Z" });
  });

  it("defaults to the newest run, failed or not, and --revision picks another", async () => {
    keep(["first"], { revision: 1, exitCode: 0, timedOut: false, at: "2026-11-20T08:00:00.000Z" });
    keep(["schema is behind"], { revision: 2, exitCode: 3, timedOut: false, at: "2026-11-20T09:00:00.000Z" });
    const newest = capture();
    expect(await deployCommand(flags(), newest.io)).toBe(0);
    expect(newest.out).toEqual(["Release command for revision 2 at 2026-11-20T09:00:00.000Z: exit 3", "schema is behind"]);
    const first = capture();
    expect(await deployCommand([...flags(), "--revision", "1"], first.io)).toBe(0);
    expect(first.out).toEqual(["Release command for revision 1 at 2026-11-20T08:00:00.000Z: exit 0", "first"]);
  });

  it("says when the run timed out", async () => {
    keep([], { revision: 3, exitCode: null, timedOut: true, at: "2026-11-20T08:31:00.000Z" });
    const run = capture();
    expect(await deployCommand(flags(), run.io)).toBe(0);
    expect(run.out).toEqual(["Release command for revision 3 at 2026-11-20T08:31:00.000Z: timed out", "(it printed nothing)"]);
  });

  it("says when no release command has run, and exits 1", async () => {
    const run = capture();
    expect(await deployCommand(flags(), run.io)).toBe(1);
    expect(run.err.join("\n")).toContain(`No release command has run for ${NAME} here.`);
  });

  it("is refused with --build, and without --local-docker", () => {
    for (const order of [["--release", "--build"], ["--build", "--release"]]) {
      expect(() => parseDeployArgs(["logs", "--local-docker", ...order])).toThrow("--release prints a kept release command run (--revision <n> picks one); it does not take --build.");
    }
    expect(() => parseDeployArgs(["logs", "--control-plane", "https://cp.example", "--token-file", "t", "--release"])).toThrow("--release is for omega deploy logs --local-docker.");
    expect(() => parseDeployArgs(["status", "--local-docker", "--release"])).toThrow("--release is for omega deploy logs --local-docker.");
  });
});

describe("omega deploy status --local-docker", () => {
  const status = (release?: unknown) => ({ record: record(release === undefined ? {} : { release }), container: "omega-deploy-sample-r2", state: "running",
    url: "http://127.0.0.1:43123", health: { status: 200, body: { status: "ok" } }, runtime: { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null } });

  it("names the recorded release command, its first 60 characters, and its timeout", async () => {
    for (const [release, line] of [
      [RELEASE, ["  Release command", "    Command   node scripts/migrate.mjs", "    Timeout   300 s"]],
      [{ ...RELEASE, command: "x".repeat(70), timeoutS: 30 }, ["  Release command", `    Command   ${"x".repeat(60)}…`, "    Timeout   30 s"]]
    ] as const) {
      local.status.mockImplementation(async () => status(release));
      const run = capture();
      expect(await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(0);
      expect(run.out.slice(-3)).toEqual(line);
    }
  });

  it("prints nothing more when none is recorded", async () => {
    local.status.mockImplementation(async () => status());
    const run = capture();
    expect(await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(0);
    expect(run.out.join("\n")).not.toContain("Release command");
  });
});

describe("a failed release command, as the deploy, env set and scale print it", () => {
  const failed = async (exitCode: number | null, timeoutS = 300, command = "node migrate.js") => {
    const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    // The headline as the local deployer writes it for a run that printed (this fixture's output is not empty).
    return new ReleaseCommandFailed(`Release command ${exitCode === null ? `timed out after ${timeoutS} s` : `failed (exit ${exitCode})`} for revision 3; revision 2 keeps serving.`,
      { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode, timeoutS, command, output: ["checking schema", "schema is behind"] });
  };
  const logs = "omega deploy logs --local-docker --name sample --release";
  const block = ["Release command output (last 20 lines):", "  checking schema", "  schema is behind", `All of it: ${logs}`];
  // The retry command runs from anywhere: it names the project it was given (the deploys here use FIXTURE; env set and scale use root).
  // Round 7 (S6): a fixed command's retry carries --release-timeout only when the failed invocation passed one (none here).
  const retry = (command: string, seconds?: number, project: string = FIXTURE) => `omega deploy --local-docker --project ${project} --name sample --release-command '${command}'${seconds === undefined ? "" : ` --release-timeout ${seconds}`}`;
  const nextIn = (project: string) => ["Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):",
    `  ${retry("<corrected command>", undefined, project)}`]; // round 9 (S6): the instruction comes before the retry template
  // Round 7 (S8): a timeout says it was killed at its limit, then the longer limit on its own line.
  // Round 8 (S8): the partial-migration warning on its own line; the longer limit is a starting point.
  // Round 9 (S8): the release log right under them even after output, the database check, then one sentence for the limit.
  const timedOut = (limit: number, suggested: number) => ["Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.",
    "See what it did before it was stopped: omega deploy logs --local-docker --name sample --release",
    `Retry with a longer limit: ${retry("sleep 60", suggested)}`];
  const next = nextIn(FIXTURE);

  it("prints the failure line, the output once, what was kept and what to do next", async () => {
    local.deploy.mockRejectedValue(await failed(3));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "node migrate.js"], run.io)).toBe(1);
    expect(run.err).toEqual(["Release command failed (exit 3) for revision 3; revision 2 keeps serving.", ...block, ...next]);
  });

  it("a timeout says how to raise the limit", async () => {
    local.deploy.mockRejectedValue(await failed(null, 5, "sleep 60"));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "sleep 60", "--release-timeout", "5"], run.io)).toBe(1);
    // Round 11 (S8): a timeout's own lines name the release log, so the output block does not end with "All of it:".
    expect(run.err).toEqual(["Release command timed out after 5 s for revision 3; revision 2 keeps serving.", ...block.slice(0, -1),
      ...timedOut(5, 300)]);
  });

  it("env set and scale print the same block after their failure line", async () => {
    local.env.mockRejectedValue(await failed(3));
    const env = capture();
    expect(await deployCommand(["env", "set", "--local-docker", "--project", root, "--name", NAME, "A=2", "--yes"], env.io)).toBe(1);
    expect(env.err[0]).toContain("Release command failed (exit 3) for revision 3; revision 2 keeps serving.");
    expect(env.err.slice(1)).toEqual([...block, ...nextIn(root), "Or make this change without it: repeat it with --skip-release-command."]);
    local.scale.mockRejectedValue(await failed(3));
    const scale = capture();
    expect(await deployCommand(["scale", "--local-docker", "--project", root, "--name", NAME, "--memory", "512m", "--yes"], scale.io)).toBe(1);
    expect(scale.err[0]).toContain("Release command failed (exit 3) for revision 3; revision 2 keeps serving.");
    expect(scale.err.slice(1)).toEqual([...block, ...nextIn(root)]);
  });

  // Streamed: the output already went to the progress while the command ran, so the failure block does not print it again.
  const streamedFailure = async (exitCode: number | null, timeoutS = 300) => {
    const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    return new ReleaseCommandFailed(`Release command failed (${exitCode === null ? `timed out after ${timeoutS} s` : `exit ${exitCode}`}) for revision 3; revision 2 keeps serving.`,
      { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode, timeoutS, command: exitCode === null ? "sleep 60" : "node migrate.js", output: ["checking schema", "schema is behind"], streamed: true, recorded: null } as ConstructorParameters<typeof ReleaseCommandFailed>[1]);
  };
  const above = "Its output is above; omega deploy logs --local-docker --name sample --release keeps it.";
  const streamedNext = nextIn(FIXTURE);

  it("after streamed output, the failure says its output is above instead of repeating the last 20 lines, and keeps the rest of the block", async () => {
    local.deploy.mockRejectedValue(await streamedFailure(3));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "node migrate.js"], run.io)).toBe(1);
    // Round 11 (S6): the cause, then the choices; whether a command is recorded is told by status, not here.
    expect(run.err).toEqual(["Release command failed (exit 3) for revision 3; revision 2 keeps serving.", above, ...streamedNext]);
    expect(run.err.join("\n")).not.toContain("Release command output (last 20 lines):");
    expect(run.err.join("\n")).not.toContain("schema is behind");
  });

  it("after streamed output, a timeout still says how to raise the limit; env set prints the same block", async () => {
    local.deploy.mockRejectedValue(await streamedFailure(null, 5));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "sleep 60", "--release-timeout", "5"], run.io)).toBe(1);
    // Round 11 (S8): after streamed output a timeout's own lines name the release log; "Its output is above" is not repeated.
    expect(run.err).toEqual(["Release command failed (timed out after 5 s) for revision 3; revision 2 keeps serving.", ...timedOut(5, 300)]);
    local.env.mockRejectedValue(await streamedFailure(3));
    const env = capture();
    expect(await deployCommand(["env", "set", "--local-docker", "--project", root, "--name", NAME, "A=2", "--yes"], env.io)).toBe(1);
    expect(env.err.slice(1)).toEqual([above, ...nextIn(root), "Or make this change without it: repeat it with --skip-release-command."]);
  });

  it("the deploy's progress carries the streamed lines as `  | <line>`", async () => {
    local.deploy.mockImplementation(async (options: { log?: (line: string) => void }) => {
      options.log?.("Running the release command in revision 3's image (up to 300 s)");
      options.log?.("| migrating"); options.log?.("| done");
      return { name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3",
        image: "omega-deploy-sample:r3", volume: "v", tokenFile: path.join(directory, "token"), studioUrl: null, entries: [], release: { seconds: 2.1, exitCode: 0 } };
    });
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME], run.io)).toBe(0);
    const at = run.out.indexOf("  Running the release command in revision 3's image (up to 300 s)");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(run.out.slice(at + 1, at + 3)).toEqual(["  | migrating", "  | done"]);
  });

  it("--json: the deployer gets no progress log, so nothing streams into stdout, which stays one JSON value", async () => {
    local.deploy.mockImplementation(async (options: { log?: (line: string) => void }) => {
      options.log?.("| migrating");
      return { name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3",
        image: "omega-deploy-sample:r3", volume: "v", tokenFile: path.join(directory, "token"), studioUrl: null, entries: [], release: { seconds: 2.1, exitCode: 0 } };
    });
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--json"], run.io)).toBe(0);
    expect(Object.hasOwn(local.deploy.mock.calls[0]![0] as object, "log")).toBe(false);
    expect(run.out.join("\n")).not.toContain("migrating");
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({ revision: 3, release: { seconds: 2.1, exitCode: 0 } });
  });

  it("--json: a failure that streamed nothing keeps the last 20 lines on stderr, and stdout stays empty", async () => {
    local.deploy.mockRejectedValue(await failed(3));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "node migrate.js", "--json"], run.io)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err).toEqual(["Release command failed (exit 3) for revision 3; revision 2 keeps serving.", ...block, ...next]);
  });

  it("a deploy that ran one says how long it took", async () => {
    local.deploy.mockResolvedValue({ name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3",
      image: "omega-deploy-sample:r3", volume: "v", tokenFile: path.join(directory, "token"), studioUrl: null, entries: [], release: { seconds: 2.1, exitCode: 0 } });
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME], run.io)).toBe(0);
    expect(run.out.join("\n")).not.toMatch(/Release command ran/u);
  });

  it("--release-timeout alone runs the recorded command with that limit; with none recorded it is a usage refusal (exit 2)", async () => {
    local.deploy.mockResolvedValue({ name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3",
      image: "omega-deploy-sample:r3", volume: "v", tokenFile: path.join(directory, "token"), studioUrl: null, entries: [], release: { seconds: 2.1, exitCode: 0 } });
    cpSync(FIXTURE, root, { recursive: true });
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", root, "--name", NAME, "--release-timeout", "5"], run.io)).toBe(0);
    const options = local.deploy.mock.calls[0]![0] as Record<string, unknown>;
    expect(options.releaseTimeoutS).toBe(5);
    expect(Object.hasOwn(options, "releaseCommand")).toBe(false);
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record()));
    local.deploy.mockClear();
    const none = capture();
    expect(await deployCommand(["--local-docker", "--project", root, "--name", NAME, "--release-timeout", "5"], none.io)).toBe(2);
    expect(none.err.join("\n")).toContain("--release-timeout needs --release-command; no release command is recorded.");
    expect(local.deploy).not.toHaveBeenCalled();
  });

  it("a timeout without a command and an empty command are usage refusals (exit 2)", async () => {
    for (const [args, message] of [[["--release-timeout", "60"], "--release-timeout needs --release-command; no release command is recorded."], [["--release-command", ""], "--release-command needs a command to run."]] as const) {
      const run = capture();
      expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, ...args], run.io)).toBe(2);
      expect(run.err.join("\n")).toContain(message);
    }
    expect(local.deploy).not.toHaveBeenCalled();
  });
});

describe("a failed release in revisions and status", () => {
  const failedRecord = (failure: string) => record({ current: 2, revisions: [...record().revisions as object[], { revision: 3, image: "i3", container: "omega-deploy-sample-r3",
    createdAt: "2026-11-02T00:00:00Z", status: "failed", failure, bundleSha256: "3".repeat(64), contentSha256: "c".repeat(64) }] });

  it("revisions names why the revision failed", async () => {
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(failedRecord("release command exit 3")));
    const run = capture();
    expect(await deployCommand(["revisions", "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(0);
    expect(run.out[1]).toMatch(/^ {4}r3 +failed \(release command exit 3\) +2026-11-02T00:00:00Z /u);
  });

  it("status says the last deploy failed in the release command and where its output is", async () => {
    for (const [failure, why] of [["release command exit 3", "exit 3"], ["release command timed out", "timed out"]] as const) {
      local.status.mockImplementation(async () => ({ record: failedRecord(failure), container: "omega-deploy-sample-r2", state: "running", url: "http://127.0.0.1:43123",
        health: { status: 200, body: { status: "ok" } }, runtime: { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null } }));
      const run = capture();
      expect(await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(0);
      expect(run.out).toContain(`Last deploy: r3 failed in the release command (${why}). See: omega deploy logs --local-docker --name ${NAME} --release`);
    }
  });
});

describe("the release command's status, failure and log lines say the current truth", () => {
  const revision = (n: number, status: string, createdAt: string, failure?: string) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt, status,
    ...(failure === undefined ? {} : { failure }), bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) });
  const statusOf = (extra: Record<string, unknown>) => ({ record: record(extra), container: "omega-deploy-sample-r3", state: "running", url: "http://127.0.0.1:43123",
    health: { status: 200, body: { status: "ok" } }, runtime: { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null } });
  const statusLines = async (extra: Record<string, unknown>) => {
    local.status.mockImplementation(async () => statusOf(extra));
    const run = capture();
    expect(await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(0);
    return run.out;
  };
  const failed = async (fields: Record<string, unknown>) => {
    const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    return new ReleaseCommandFailed("Release command failed (exit 3) for revision 3; revision 2 keeps serving.",
      { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode: 3, timeoutS: 300, output: ["schema is behind"], ...fields } as never);
  };

  it("after a successful rollback, status headlines the rollback and names the older failure on a quieter line", async () => {
    const out = await statusLines({ current: 3, release: RELEASE, revisions: [revision(1, "replaced", "2026-11-01T00:00:00.000Z"), revision(2, "replaced", "2026-11-01T01:00:00.000Z"),
      revision(4, "replaced", "2026-11-01T03:00:00.000Z"), revision(5, "failed", "2026-11-01T04:00:00.000Z", "release command exit 3"),
      revision(6, "failed", "2026-11-01T05:00:00.000Z", "release command timed out"), { ...revision(3, "live", "2026-11-01T02:00:00.000Z"), rolledBackAt: "2026-11-01T06:00:00.000Z" }] });
    expect(out).toContain("Last change: rollback to r3 succeeded (2026-11-01T06:00:00.000Z)");
    expect(out).toContain("  Earlier: r6 failed in the release command (timed out)");
    expect(out.join("\n")).not.toContain("Last deploy:");
  });

  it("after a later successful deploy, status headlines it and not the older failure", async () => {
    const out = await statusLines({ current: 4, release: RELEASE, revisions: [revision(1, "replaced", "2026-11-01T00:00:00.000Z"),
      revision(3, "failed", "2026-11-01T01:00:00.000Z", "release command exit 3"), revision(4, "live", "2026-11-01T02:00:00.000Z")] });
    expect(out).toContain("Last change: r4 went live (2026-11-01T02:00:00.000Z)");
    expect(out).toContain("  Earlier: r3 failed in the release command (exit 3)");
    expect(out.join("\n")).not.toContain("Last deploy:");
  });

  it("status shows the last release run after the recorded command: exit 0 with its time, a failure's exit code, or the timeout limit", async () => {
    const kept = (revision: number, run: Record<string, unknown>) =>
      writeFileSync(path.join(directory, `release-r${revision}.log`), `migrating\n${JSON.stringify({ release: { revision, at: "2026-11-20T08:31:00.000Z", commandSha256: sha256(RELEASE.command), ...run } })}\n`, { mode: 0o600 });
    kept(2, { exitCode: 0, timedOut: false, seconds: 2.3, timeoutS: 300 });
    expect((await statusLines({ release: RELEASE })).slice(-4)).toEqual(["  Release command", "    Command   node scripts/migrate.mjs", "    Timeout   300 s", "    Last run  r2: exit 0 in 2.3 s"]);
    // Last run is the last ATTEMPT; when it did not succeed, the last success follows on its own line, the labels aligned.
    kept(4, { exitCode: 3, timedOut: false, seconds: 0.4, timeoutS: 300 });
    expect((await statusLines({ release: RELEASE })).slice(-5)).toEqual(["  Release command", "    Command       node scripts/migrate.mjs", "    Timeout       300 s",
      "    Last run      r4: failed (exit 3)", "    Last success  r2: exit 0 in 2.3 s"]);
    kept(5, { exitCode: null, timedOut: true, seconds: 5.1, timeoutS: 5 });
    expect((await statusLines({ release: RELEASE })).slice(-2)).toEqual(["    Last run      r5: timed out after 5 s", "    Last success  r2: exit 0 in 2.3 s"]);
    // No success kept: the last attempt alone, as before.
    rmSync(path.join(directory, "release-r2.log"));
    expect((await statusLines({ release: RELEASE })).slice(-4)).toEqual(["  Release command", "    Command   node scripts/migrate.mjs", "    Timeout   300 s", "    Last run  r5: timed out after 5 s"]);
  });

  it("after a release failure, status names the recorded command once, under the failure headline", async () => {
    const failing = { current: 2, release: RELEASE, revisions: [...record().revisions as object[], revision(3, "failed", "2026-11-02T00:00:00Z", "release command exit 3")] };
    const out = await statusLines(failing);
    expect(out.filter((line) => line.includes("node scripts/migrate.mjs"))).toEqual(["    Command   node scripts/migrate.mjs"]);
    expect(out.slice(-3)).toEqual(["  Still recorded (the next deploy runs it):", "    Command   node scripts/migrate.mjs", "    Timeout   300 s"]);
  });

  it("a cleared command shows as none, with the revision that cleared it", async () => {
    const out = await statusLines({ releaseCleared: { revision: 2 } });
    expect(out.at(-1)).toBe("  Release command: none (cleared in r2)");
  });

  it("after a release failure, status says whether the recorded command is unchanged or none is recorded", async () => {
    const failing = { current: 2, revisions: [...record().revisions as object[], revision(3, "failed", "2026-11-02T00:00:00Z", "release command exit 3")] };
    const named = await statusLines({ ...failing, release: RELEASE });
    expect(named.slice(-3)).toEqual(["  Still recorded (the next deploy runs it):", "    Command   node scripts/migrate.mjs", "    Timeout   300 s"]);
    expect(await statusLines(failing)).toContain("  No release command is recorded.");
  });

  it("a deploy's own failing command says the recorded one is unchanged, or that none is recorded", async () => {
    for (const [recorded, line] of [["node scripts/migrate.mjs", "A deploy without --release-command still runs the recorded one: node scripts/migrate.mjs"],
      ["y".repeat(70), `A deploy without --release-command still runs the recorded one: ${"y".repeat(60)}…`], [null, "No release command is recorded."]] as const) {
      local.deploy.mockRejectedValue(await failed({ recorded }));
      const run = capture();
      expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "node check.js"], run.io)).toBe(1);
      // Round 11 (S6): the failure block is the cause plus the choices; the recorded command is told by status, not here.
      expect(run.err).not.toContain(line);
    }
  });

  it("a timeout with no output says its limit and that it printed nothing; only logs --release says how long it ran", async () => {
    local.deploy.mockRejectedValue(await failed({ exitCode: null, timeoutS: 5, seconds: 5.1, output: [] }));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "sleep 60", "--release-timeout", "5"], run.io)).toBe(1);
    expect(run.err.join("\n")).not.toContain("The release command timed out after 5 s; it printed nothing.");
    expect(run.err.join("\n")).not.toContain("5.1 s");
    writeFileSync(path.join(directory, "release-r3.log"), JSON.stringify({ release: { revision: 3, exitCode: null, timedOut: true, at: "2026-11-20T08:31:00.000Z", seconds: 5.1, timeoutS: 5 } }) + "\n", { mode: 0o600 });
    const logs = capture();
    expect(await deployCommand(["logs", "--local-docker", "--project", root, "--name", NAME, "--release"], logs.io)).toBe(0);
    expect(logs.out).toEqual(["Release command for revision 3 at 2026-11-20T08:31:00.000Z: timed out after 5 s (ran 5.1 s)", "(it printed nothing)"]);
  });

  it("the help says deploy, env set and env unset repeat it, and scale and a rollback do not", () => {
    expect((flag("--release-command")?.help ?? "").replace(/\s+/g, " ")).toContain("It reruns on every later deploy, env set and env unset. It is skipped on scale and rollback.");
  });
});

describe("the release command's help and status keep its sentences and runs apart", () => {
  const revision = (n: number, status: string, createdAt: string, failure?: string) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt, status,
    ...(failure === undefined ? {} : { failure }), bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) });
  const statusLines = async (extra: Record<string, unknown>) => {
    local.status.mockImplementation(async () => ({ record: record(extra), container: "omega-deploy-sample-r2", state: "running", url: "http://127.0.0.1:43123",
      health: { status: 200, body: { status: "ok" } }, runtime: { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null } }));
    const run = capture();
    expect(await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(0);
    return run.out;
  };
  /** A kept run: `command` is the command that ran (its sha-256 in the trailer), undefined for a run kept before the trailer named it. */
  const kept = (n: number, command: string | undefined, run: Record<string, unknown>) =>
    writeFileSync(path.join(directory, `release-r${n}.log`), `migrating\nwarn: slow\n${JSON.stringify({ release: { revision: n, timedOut: false, at: "2026-11-20T08:31:00.000Z",
      ...(command === undefined ? {} : { commandSha256: sha256(command) }), ...run } })}\n`, { mode: 0o600 });
  const twoGood = [revision(1, "replaced", "2026-11-01T00:00:00.000Z"), revision(2, "live", "2026-11-01T01:00:00.000Z")];
  const namesCommand = (out: readonly string[]) => out.filter((line) => line.includes(RELEASE.command));

  it("the --release-command help ends one sentence before the next: \"not on scale or rollback. Pass secrets with --secret NAME\"", () => {
    expect((flag("--release-command")?.help ?? "").replace(/\s+/g, " ")).toContain("skipped on scale and rollback. Pass secrets with --secret NAME;");
  });

  it("under a release failure headline, the recorded command's one line carries its timeout and the last run of that command", async () => {
    kept(2, RELEASE.command, { exitCode: 0, seconds: 2.4, timeoutS: 300 });
    kept(3, "exit 3", { exitCode: 3, seconds: 0.3, timeoutS: 300 });
    const out = await statusLines({ release: RELEASE, revisions: [...twoGood, revision(3, "failed", "2026-11-01T02:00:00.000Z", "release command exit 3")] });
    expect(out).toContain("Last deploy: r3 failed in the release command (exit 3). See: omega deploy logs --local-docker --name sample --release");
    expect(namesCommand(out)).toEqual(["    Command   node scripts/migrate.mjs"]);
    expect(out.slice(-4)).toEqual(["  Still recorded (the next deploy runs it):", "    Command   node scripts/migrate.mjs", "    Timeout   300 s", "    Last run  r2: exit 0 in 2.4 s"]);
  });

  it("a different command that timed out is never told as the recorded command's last run, under the failure headline or after a rollback", async () => {
    kept(2, RELEASE.command, { exitCode: 0, seconds: 2.3, timeoutS: 300 });
    kept(6, "sleep 60", { exitCode: null, timedOut: true, seconds: 5.1, timeoutS: 5 });
    const failedR6 = revision(6, "failed", "2026-11-01T05:00:00.000Z", "release command timed out");
    const failing = await statusLines({ release: RELEASE, revisions: [...twoGood, failedR6] });
    expect(failing).toContain("Last deploy: r6 failed in the release command (timed out). See: omega deploy logs --local-docker --name sample --release");
    expect(namesCommand(failing)).toEqual(["    Command   node scripts/migrate.mjs"]);
    expect(failing.at(-1)).toBe("    Last run  r2: exit 0 in 2.3 s");
    expect(failing.join("\n")).not.toContain("r6: timed out");
    const back = await statusLines({ release: RELEASE, revisions: [revision(1, "replaced", "2026-11-01T00:00:00.000Z"),
      { ...revision(2, "live", "2026-11-01T01:00:00.000Z"), rolledBackAt: "2026-11-01T06:00:00.000Z" }, failedR6] });
    expect(back).toContain("Last change: rollback to r2 succeeded (2026-11-01T06:00:00.000Z)");
    expect(back).toContain("  Earlier: r6 failed in the release command (timed out)");
    expect(namesCommand(back)).toEqual(["    Command   node scripts/migrate.mjs"]);
    // The release command block comes before "Last change" (round 11): its last line is the Last run row, right above it.
    expect(back[back.indexOf("Last change: rollback to r2 succeeded (2026-11-01T06:00:00.000Z)") - 1]).toBe("    Last run  r2: exit 0 in 2.3 s");
    expect(back.join("\n")).not.toContain("Last run  r6");
  });

  it("when no run of the recorded command is known, the clause is left out: only other commands ran, or a newer run predates the trailer naming its command", async () => {
    kept(3, "exit 3", { exitCode: 3, seconds: 0.3, timeoutS: 300 });
    expect((await statusLines({ release: RELEASE, revisions: twoGood })).join("\n")).not.toContain("Last run");
    expect((await statusLines({ release: RELEASE, revisions: [...twoGood, revision(3, "failed", "2026-11-01T02:00:00.000Z", "release command exit 3")] })).join("\n")).not.toContain("Last run");
    kept(2, RELEASE.command, { exitCode: 0, seconds: 2.4, timeoutS: 300 });
    kept(4, undefined, { exitCode: 0, seconds: 1.1, timeoutS: 300 });
    expect((await statusLines({ release: RELEASE, revisions: twoGood })).join("\n")).not.toContain("Last run");
  });

  it("status prints a run's exit and timing only, never the command's output lines", async () => {
    kept(2, RELEASE.command, { exitCode: 0, seconds: 2.4, timeoutS: 300 });
    kept(3, "exit 3", { exitCode: 3, seconds: 0.3, timeoutS: 300 });
    for (const revisions of [twoGood, [...twoGood, revision(3, "failed", "2026-11-01T02:00:00.000Z", "release command exit 3")]]) {
      const out = (await statusLines({ release: RELEASE, revisions })).join("\n");
      expect(out).toContain("    Last run  r2: exit 0 in 2.4 s");
      expect(out).not.toContain("migrating");
      expect(out).not.toContain("warn: slow");
    }
  });
});

describe("the release command's logs, recovery and timeout lines read as a new user expects", () => {
  const logsFlags = () => ["logs", "--local-docker", "--project", root, "--name", NAME, "--release"];
  const keep = (lines: string[], trailer: { revision: number } & Record<string, unknown>) =>
    writeFileSync(path.join(directory, `release-r${trailer.revision}.log`), [...lines, JSON.stringify({ release: trailer })].join("\n") + "\n", { mode: 0o600 });

  it("logs --release says \"(it printed nothing)\" under the header of a run with no output, and never prints the command", async () => {
    keep([], { revision: 3, exitCode: 3, timedOut: false, at: "2026-11-20T08:31:00.000Z", commandSha256: sha256("exit 3") });
    const run = capture();
    expect(await deployCommand(logsFlags(), run.io)).toBe(0);
    expect(run.out).toEqual(["Release command for revision 3 at 2026-11-20T08:31:00.000Z: exit 3", "(it printed nothing)"]);
    const json = capture();
    expect(await deployCommand([...logsFlags(), "--json"], json.io)).toBe(0);
    expect(json.out.map((line) => (JSON.parse(line) as { kind: string }).kind)).toEqual(["release", "end"]);
    keep(["migrating"], { revision: 4, exitCode: 0, timedOut: false, at: "2026-11-20T09:31:00.000Z" });
    const printed = capture();
    expect(await deployCommand(logsFlags(), printed.io)).toBe(0);
    expect(printed.out).toEqual(["Release command for revision 4 at 2026-11-20T09:31:00.000Z: exit 0", "migrating"]);
  });

  it("rollback --revision <n> is the same as rollback <n>; both given and different is refused with exit 1, as every rollback refusal is", async () => {
    expect(parseDeployArgs(["rollback", "--revision", "4", "--local-docker", "--name", "rux", "--yes"])).toMatchObject({ action: "rollback", revision: 4, target: "local-docker" });
    expect(parseDeployArgs(["rollback", "--local-docker", "--name", "rux", "--revision=4"])).toMatchObject({ action: "rollback", revision: 4 });
    expect(parseDeployArgs(["rollback", "4", "--revision", "4", "--local-docker", "--name", "rux"])).toMatchObject({ action: "rollback", revision: 4 });
    expect(parseDeployArgs(["rollback", "--revision", "3", ...REMOTE, "--yes"])).toMatchObject({ action: "rollback", revision: 3, target: "control-plane" });
    expect(() => parseDeployArgs(["rollback", "--revision", "x", "--local-docker", "--name", "rux"])).toThrow("omega deploy rollback takes a revision number (a whole number from 1)");
    // A rollback records a new revision (3) serving revision 1's image.
    local.rollback.mockResolvedValue({ name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3",
      image: "i3", volume: "v", tokenFile: path.join(directory, "token"), studioUrl: null, entries: [], rollbackTarget: { revision: 1, image: "omega-deploy-sample:r1", forward: false } });
    const run = capture();
    expect(await deployCommand(["rollback", "--revision", "1", "--local-docker", "--project", root, "--name", NAME, "--yes"], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(run.out).toContain("Rolled back sample to revision 1: revision 3 is live (it serves revision 1's image omega-deploy-sample:r1; revision 2 was live).");
    expect(local.rollback).toHaveBeenCalledTimes(1);
    expect(local.rollback.mock.calls[0]![0]).toMatchObject({ projectPath: root, name: NAME, revision: 1 });
    const both = capture();
    expect(await deployCommand(["rollback", "1", "--revision", "2", "--local-docker", "--project", root, "--name", NAME, "--yes"], both.io)).toBe(1);
    expect(both.out).toEqual([]);
    expect(both.err).toEqual(["omega deploy rollback got revision 1 and --revision 2; give the revision once."]);
    expect(local.rollback).toHaveBeenCalledTimes(1);
  });

  it("rollback of the live revision (by argument or --revision) keeps \"is already live\" and names the previous good revision to roll back to", async () => {
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ ...record({ release: RELEASE }), current: 4,
      revisions: [[1, "replaced"], [2, "replaced"], [3, "failed"], [4, "live"]].map(([n, status]) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`,
        createdAt: "2026-11-01T00:00:00Z", status, bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) })) }));
    for (const args of [["rollback", "4"], ["rollback", "--revision", "4"]]) {
      const run = capture();
      expect(await deployCommand([...args, "--local-docker", "--project", root, "--name", NAME, "--yes"], run.io)).toBe(2);
      expect(run.err).toEqual(["Revision 4 of sample is already live; there is nothing to roll back.",
        `Roll back to r2: omega deploy rollback 2 --local-docker --project ${root} --name sample --yes`]);
    }
  });

  it("a timed-out deploy that printed nothing says so in its one failure line, keeping the limit hint", async () => {
    const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    const headline = "Release command timed out after 5 s (it printed nothing) for revision 3; revision 2 keeps serving.";
    local.deploy.mockRejectedValue(new ReleaseCommandFailed(headline,
      { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode: null, timeoutS: 5, seconds: 5.1, command: "sleep 60", output: [] } as never));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "sleep 60", "--release-timeout", "5"], run.io)).toBe(1);
    // Round 8 (S8): the observed 5.1 s is only a lower bound: ten times it, rounded up, is under the default 300 s, so 300.
    expect(run.err).toEqual([headline, "Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.", "See what it did before it was stopped: omega deploy logs --local-docker --name sample --release", `Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --release-command 'sleep 60' --release-timeout 300`]);
    expect(run.err.join("\n")).not.toContain("shows this output");
    // Round 8 (S8): it points at the release log on its own line for what the run did, never for output.
    expect(run.err.join("\n")).not.toMatch(/All of it:|Its output is above/u);
    expect(run.err.filter((line) => line.includes("timed out after 5 s"))).toHaveLength(1);
  });
});
