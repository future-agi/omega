// Follow-ups of the record-proof round: the retry line of a deploy that dropped a secret with --yes carries no --yes (round 6: the retry asks
// again); a release command is
// masked (the deploy's own secret values, then every known secret shape) BEFORE it is cut to 60 characters, in the retry line, in the
// "recorded release command is unchanged" line and in the env confirmation's "This re-runs the release command:" line, and a command the
// mask changed is never printed as a runnable one. The deployer, the record reader and the Docker proof are seams; nothing talks to Docker.
// Secret values here are obvious sentinels that must never reach an output.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), env: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // The env proof seams (deploy-env.ts asks them before the deployer, which is a seam here): proven.
  return { ...actual, refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true, deployLocalDocker: local.deploy, changeLocalDockerEnv: local.env, localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
const VALUE = "sentinel-planted-0001";
const SK = `sk-${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}`; // a known secret shape (a sk- key), assembled so no scanner reads it as a real one
const AKIA = `AKIA${"ABCDEFGHIJKLMNOP"}`;
let root: string, directory: string;
const failureOf = async (command: string | undefined, extra: Record<string, unknown> = {}, timeoutS = 3, exitCode: number | null = null) => {
  const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return new ReleaseCommandFailed(`Release command ${exitCode === null ? "timed out" : "failed"} for revision 3; revision 2 keeps serving.`,
    { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode, timeoutS, output: [], ...(command === undefined ? {} : { command }), ...extra } as never);
};
function writeRecord(release: Record<string, unknown> | undefined) {
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 2,
    ...(release === undefined ? {} : { release }),
    revisions: [1, 2].map((n) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z", status: n === 2 ? "live" : "replaced",
      bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), environment: { env: {}, secrets: ["API_KEY", "DB_PASSWORD"] } })) }));
}
function capture(env: NodeJS.ProcessEnv = {}, terminal: { isTty?: boolean; confirm?: (question: string) => Promise<boolean> } = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => `${out.join("\n")}\n${err.join("\n")}`,
    io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env, ...terminal } as never };
}
const recordedSecrets = { name: NAME, revision: 2, live: true, recorded: true, env: {}, secrets: ["API_KEY", "DB_PASSWORD"] };

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r5-followups-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeRecord({ command: "node scripts/migrate.mjs", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" });
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true);
  local.envOf.mockResolvedValue(recordedSecrets);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const deployArgs = (...rest: string[]) => ["--local-docker", "--project", FIXTURE, "--name", NAME, ...rest];
const envArgs = (verb: string, ...rest: string[]) => ["env", verb, "--local-docker", "--project", root, "--name", NAME, ...rest];
const retryLine = (err: readonly string[]) => err.find((line) => line.includes("omega deploy --local-docker"))!;

describe("the retry of a deploy that dropped a recorded secret with --yes", () => {
  it("RETRY-YES: a failed release after a --yes that dropped API_KEY carries no --yes, so running it again asks before it drops API_KEY", async () => {
    local.deploy.mockRejectedValue(await failureOf("sleep 60"));
    const run = capture({ DB_PASSWORD: VALUE }, { isTty: false });
    expect(await deployCommand(deployArgs("--secret", "DB_PASSWORD", "--yes"), run.io)).toBe(1);
    const retry = retryLine(run.err);
    // Round 7 (S6, S8): the retry keeps the dropped API_KEY (its export is printed first), on its own "Retry with a longer limit:" line.
    expect(retry).toBe(`Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --secret API_KEY --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 300`);
    expect(retry).not.toContain("--yes");
    expect(run.all()).not.toContain(VALUE);
  });

  it("RETRY-YES-EXIT-FAILURE: the exit-code retry carries no --yes either", async () => {
    local.deploy.mockRejectedValue(await failureOf("node migrate.js", {}, 45, 3));
    const run = capture({ DB_PASSWORD: VALUE }, { isTty: false });
    expect(await deployCommand(deployArgs("--secret", "DB_PASSWORD", "--yes"), run.io)).toBe(1);
    expect(retryLine(run.err).endsWith("--release-command '<corrected command>'")).toBe(true); // no --release-timeout was passed
  });

  it("RETRY-YES-PLACEHOLDER: a placeholder retry carries no --yes", async () => {
    local.deploy.mockRejectedValue(await failureOf(`node ${"x".repeat(70)}`, { recorded: null }));
    const run = capture({ DB_PASSWORD: VALUE }, { isTty: false });
    expect(await deployCommand(deployArgs("--secret", "DB_PASSWORD", "--yes"), run.io)).toBe(1);
    expect(retryLine(run.err)).toBe(`Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --secret API_KEY --secret DB_PASSWORD --release-command '<the same command>' --release-timeout 300`);
  });

  it("RETRY-YES-FOLLOWS-ORIGINAL: a deploy that passed every recorded secret has no --yes in its retry, with --yes or without it", async () => {
    local.deploy.mockRejectedValue(await failureOf("sleep 60"));
    for (const [extra, ending] of [[[], "--release-timeout 300"], [["--yes"], "--release-timeout 300"]] as const) {
      const run = capture({ DB_PASSWORD: VALUE, API_KEY: VALUE }, { isTty: false });
      expect(await deployCommand(deployArgs("--secret", "DB_PASSWORD", "--secret", "API_KEY", ...extra), run.io)).toBe(1);
      expect(retryLine(run.err).endsWith(ending)).toBe(true);
      expect(retryLine(run.err)).not.toContain("--yes");
    }
  });

  it("RETRY-NO-YES-WHEN-ASKED: a drop confirmed at the terminal (no --yes) has no --yes in its retry: the retry asks again", async () => {
    local.deploy.mockRejectedValue(await failureOf("sleep 60"));
    const confirm = vi.fn(async () => true);
    const run = capture({ DB_PASSWORD: VALUE }, { isTty: true, confirm });
    expect(await deployCommand(deployArgs("--secret", "DB_PASSWORD"), run.io)).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(retryLine(run.err)).not.toContain("--yes");
  });

  it("RETRY-YES-UNPROVEN: an unproven record's dropped secret gives a retry without --yes, and the retry names no recorded secret", async () => {
    local.owned.mockResolvedValue(false);
    local.envOf.mockResolvedValue({ ...recordedSecrets, secrets: ["PLANTED_NAME"] });
    local.deploy.mockRejectedValue(await failureOf("sleep 60"));
    const run = capture({}, { isTty: false });
    expect(await deployCommand(deployArgs("--yes"), run.io)).toBe(1);
    expect(retryLine(run.err).endsWith("--release-timeout 300")).toBe(true);
    expect(run.all()).not.toContain("PLANTED_NAME");
  });

  it("RETRY-ENV-CHANGE: a retry after an env change needs no --yes: it passes every recorded secret, so nothing is dropped", async () => {
    local.env.mockRejectedValue(await failureOf("sleep 60"));
    const run = capture({}, { isTty: false });
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), run.io)).toBe(1);
    const retry = retryLine(run.err);
    expect(retry).toBe(`Retry with a longer limit: omega deploy --local-docker --project ${root} --name sample --secret API_KEY --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 300`);
    expect(retry).not.toContain("--yes");
    expect(run.err.at(-1)).toBe("Or make this change without it: repeat it with --skip-release-command.");
  });
});

describe("a release command is masked before the 60-character cut", () => {
  beforeEach(() => { local.envOf.mockResolvedValue({ ...recordedSecrets, secrets: [] }); }); // nothing recorded to drop: no confirmation, no --yes in a retry
  it("MASK-VALUE: a deploy's own --secret value in the command is masked in the recorded line and never runnable in the retry", async () => {
    const command = `node migrate.js --token ${VALUE}`;
    local.deploy.mockRejectedValue(await failureOf(command, { recorded: command }, 5, 3));
    const run = capture({ API_KEY: VALUE, DB_PASSWORD: VALUE }, { isTty: false });
    expect(await deployCommand(deployArgs("--secret", "API_KEY", "--secret", "DB_PASSWORD"), run.io)).toBe(1);
    expect(run.err.join("\n")).not.toContain("still runs the recorded one"); // round 11 (S6): the failure block does not repeat the recorded command
    expect(retryLine(run.err)).toMatch(/--release-command '<corrected command>'$/u); // round 7: no --release-timeout was passed
    expect(run.all()).not.toContain(VALUE);
    expect(run.all()).not.toContain("sentinel");
  });

  it("MASK-VALUE-STRADDLING-THE-CUT: a value that starts before character 60 is masked whole, not cut into an unmatchable half", async () => {
    const command = `${"x".repeat(55)} ${VALUE}`;
    local.deploy.mockRejectedValue(await failureOf(command, { recorded: command }, 5, 3));
    const run = capture({ API_KEY: VALUE, DB_PASSWORD: VALUE }, { isTty: false });
    expect(await deployCommand(deployArgs("--secret", "API_KEY", "--secret", "DB_PASSWORD"), run.io)).toBe(1);
    expect(run.err.join("\n")).not.toContain("still runs the recorded one"); // round 11 (S6): the failure block does not repeat the recorded command
    expect(run.all()).not.toContain("sent");
    expect(retryLine(run.err)).toContain("<corrected command>");
  });

  it.each([["an sk- key", SK, "sk-A1b2"], ["an AKIA key", AKIA, "AKIAABCD"]])("MASK-SHAPE: %s straddling character 60 is masked in the recorded line and the retry gets the placeholder", async (_label, token, fragment) => {
    const command = `${"x".repeat(49)} ${token}`; // the token starts at character 50
    expect(command.length).toBeGreaterThan(60);
    local.deploy.mockRejectedValue(await failureOf(command, { recorded: command }, 5, 3));
    const run = capture({}, { isTty: false });
    expect(await deployCommand(deployArgs(), run.io)).toBe(1);
    expect(run.err.join("\n")).not.toContain("still runs the recorded one"); // round 11 (S6): the failure block does not repeat the recorded command
    expect(retryLine(run.err)).toBe(`  omega deploy --local-docker --project ${FIXTURE} --name sample --release-command '<corrected command>'`); // round 9: on its own line
    expect(run.all()).not.toContain(fragment);
    expect(run.all()).not.toContain(token);
  });

  it("MASK-SHAPE-SHORT: a short command holding a secret shape is never printed as a runnable --release-command, masked or not", async () => {
    const command = `node migrate.js --key=${AKIA}`;
    expect(command.length).toBeLessThanOrEqual(60);
    // Given on the command line (recorded: null): the placeholder.
    local.deploy.mockRejectedValue(await failureOf(command, { recorded: null }, 5, 3));
    const given = capture({}, { isTty: false });
    expect(await deployCommand(deployArgs(), given.io)).toBe(1);
    expect(retryLine(given.err)).toMatch(/--release-command '<corrected command>'$/u);
    // Repeated from the record on a timeout: the record runs it, so the retry carries the limit alone.
    local.deploy.mockRejectedValue(await failureOf(command, {}, 5, null));
    const repeated = capture({}, { isTty: false });
    expect(await deployCommand(deployArgs(), repeated.io)).toBe(1);
    expect(retryLine(repeated.err)).toBe(`Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --release-timeout 300`);
    for (const text of [given.all(), repeated.all()]) { expect(text).not.toContain(AKIA); expect(text).not.toContain("[redacted] --release"); expect(text).not.toContain("--release-command 'node migrate.js"); }
  });

  it("MASK-CLEAN-COMMAND: a command with nothing to mask is still printed to run, as before", async () => {
    // A timeout: an exit-code failure's retry is a template whatever the command (round 6).
    local.deploy.mockRejectedValue(await failureOf("node scripts/migrate.mjs", { recorded: "node scripts/migrate.mjs" }, 5, null));
    const run = capture({}, { isTty: false });
    expect(await deployCommand(deployArgs(), run.io)).toBe(1);
    expect(run.err.join("\n")).not.toContain("still runs the recorded one"); // round 11 (S6): the failure block does not repeat the recorded command
    expect(retryLine(run.err)).toContain("--release-command 'node scripts/migrate.mjs' --release-timeout 300");
  });

  it("MASK-ENV-RERUN-LINE: the env confirmation's 'This re-runs the release command:' line masks a secret value and a secret shape before the cut", async () => {
    // A value this invocation gave with --secret, starting before character 60.
    writeRecord({ command: `${"x".repeat(55)} ${VALUE}`, timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" });
    const withValue = capture({ API_KEY: VALUE }, { isTty: false });
    expect(await deployCommand(envArgs("set", "A=2", "--secret", "API_KEY"), withValue.io)).toBe(2);
    expect(withValue.err.join("\n")).toContain(`This re-runs the release command: ${`${"x".repeat(55)} [redacted]`.slice(0, 60)}…`);
    expect(withValue.all()).not.toContain("sent");
    // A known shape, whichever secrets were given.
    writeRecord({ command: `${"x".repeat(49)} ${SK}`, timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" });
    const withShape = capture({}, { isTty: false });
    expect(await deployCommand(envArgs("unset", "A"), withShape.io)).toBe(2);
    expect(withShape.err.join("\n")).toContain(`This re-runs the release command: ${"x".repeat(49)} [redacted].\nTo confirm: `);
    expect(withShape.all()).not.toContain("sk-A1b2");
    expect(local.env).not.toHaveBeenCalled();
  });

  it("MASK-STATUS-LINE: deploy status masks the invocation's own secret value BEFORE the 60-character cut, for a value longer than the cut that straddles it", async () => {
    const { releaseStatusLines } = await import("./deploy-release.js");
    const { createDeployOutputRedactor } = await import("./deploy-connection-output.js");
    const long = `sentinel-status-${"v".repeat(54)}`; // 70 characters: longer than the cut
    const command = `${"x".repeat(39)} ${long}`; // starts at character 40, runs past character 60
    expect(long.length).toBeGreaterThan(60);
    const record = { revisions: [{ revision: 2, status: "live", createdAt: "2026-11-01T00:00:00Z" }], release: { command, timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" } };
    const output = createDeployOutputRedactor();
    output.remember(long);
    const lines = releaseStatusLines(record, NAME, undefined, undefined, (text) => output.text(text)).map((line) => output.text(line));
    expect(lines).toContain(`    Command   ${"x".repeat(39)} [redacted]`);
    expect(lines.join("\n")).not.toContain("sentinel");
    // Cut first and redacted after, the head of the value left by the cut no longer matches the value, so it would print.
    const cutFirst = releaseStatusLines(record, NAME).map((line) => output.text(line)).join("\n");
    expect(cutFirst).toContain("sentinel-status");
  });

  it("MASK-DEPLOYER-HELPER: shortReleaseCommand masks, then cuts, and an unmasked command is cut as before", async () => {
    const { shortReleaseCommand } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    expect(shortReleaseCommand(`${"x".repeat(55)} ${VALUE}`, [VALUE])).toBe(`${"x".repeat(55)} [redacted]`.slice(0, 60) + "…");
    expect(shortReleaseCommand(`${"x".repeat(49)} ${SK}`)).toBe(`${"x".repeat(49)} [redacted]`);
    expect(shortReleaseCommand(`${"y".repeat(70)}`)).toBe(`${"y".repeat(60)}…`);
    expect(shortReleaseCommand("node migrate.js", [VALUE])).toBe("node migrate.js");
  });
});
