// Release command round 6, from the live walk's UX lens, RED first. (1) The retry printed after a release command that exited non-zero
// is a template: '<corrected command>' stands where the failing command was, the other flags are kept, and the keep-secret retry omits --yes (a dropped
// secret is then asked about again: the user decides). A timeout's retry keeps the real command (it may be right, only slow), never
// carries --yes either, and (2) proposes twice the old limit, at most 3600 s. (4) The kept image of a failed revision is "kept for now":
// the next deploy that builds and goes live removes it, as teardown does. (5) Status annotates the last run with the later revisions
// that went live without running it (an env change with --skip-release-command, a scale, a rollback), collapsed when there are many.
// The deployer, the record reader and the Docker proof are seams; nothing talks to Docker.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalReleaseLog } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { releaseStatusLines } from "./deploy-release.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), env: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, deployLocalDocker: local.deploy, changeLocalDockerEnv: local.env, localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
const VALUE = "sentinel-planted-r6-0001";
let root: string, directory: string;
const failureOf = async (command: string | undefined, extra: Record<string, unknown>, timeoutS: number, exitCode: number | null) => {
  const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return new ReleaseCommandFailed(`Release command ${exitCode === null ? `timed out after ${timeoutS} s` : `failed (exit ${exitCode})`} for revision 3; revision 2 keeps serving.`,
    { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode, timeoutS, output: [], ...(command === undefined ? {} : { command }), ...extra } as never);
};
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => `${out.join("\n")}\n${err.join("\n")}`,
    io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env, isTty: false } as never };
}
const recordedSecrets = { name: NAME, revision: 2, live: true, recorded: true, env: {}, secrets: ["API_KEY", "DB_PASSWORD"] };

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r6-release-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 2,
    release: { command: "node scripts/migrate.mjs", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" },
    revisions: [1, 2].map((n) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z", status: n === 2 ? "live" : "replaced",
      bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), environment: { env: {}, secrets: ["API_KEY", "DB_PASSWORD"] } })) }));
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true);
  local.envOf.mockResolvedValue(recordedSecrets);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const deployArgs = (...rest: string[]) => ["--local-docker", "--project", FIXTURE, "--name", NAME, ...rest];
const envArgs = (verb: string, ...rest: string[]) => ["env", verb, "--local-docker", "--project", root, "--name", NAME, ...rest];
// Round 9 (S6): a fixed command's retry is on its own indented line, under the edit instruction.
const retryLine = (err: readonly string[]) => err.find((line) => line.includes(": omega deploy --local-docker") || line.startsWith("  omega deploy --local-docker"))!;
const BASE = `omega deploy --local-docker --project ${FIXTURE} --name sample`;

describe("R6-FIX: an exit-code failure's retry is a template with no --yes", () => {
  it("the walk's step 6: a --yes deploy that dropped API_KEY prints '<corrected command>' in place of the failing command, its other flags, and no --yes", async () => {
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { recorded: "node scripts/migrate.mjs" }, 300, 3));
    const run = capture({ DB_PASSWORD: VALUE });
    expect(await deployCommand(deployArgs("--port", "18699", "--secret", "DB_PASSWORD", "--release-command", "echo boom; exit 3", "--release-timeout", "300", "--yes"), run.io)).toBe(1);
    // The keep-secret template names API_KEY and follows the export instruction.
    const at = run.err.indexOf("Fix the command, then deploy again. To keep API_KEY (left out of this deploy), export it in this shell first.");
    // Round 11 (S6): no export line with a placeholder value; the way to drop it again is a full command with --yes.
    expect(run.err.slice(at, at + 7)).toEqual(["Fix the command, then deploy again. To keep API_KEY (left out of this deploy), export it in this shell first.",
      "Put the corrected command in place of <corrected command> in this line (as printed, it is refused):", `  ${BASE} --port 18699 --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>' --release-timeout 300`,
      "To deploy with the recorded release command (node scripts/migrate.mjs) instead:", `  ${BASE} --port 18699 --secret API_KEY --secret DB_PASSWORD`,
      "To deploy without API_KEY again instead, put the corrected command in place of <corrected command> in this line:", `  ${BASE} --port 18699 --secret DB_PASSWORD --release-command '<corrected command>' --release-timeout 300 --yes`]);
    expect(run.all()).not.toContain(VALUE);
  });

  it("a --yes deploy that dropped nothing, a repeated command and an env change's retry: each a template, none with --yes", async () => {
    local.envOf.mockResolvedValue({ ...recordedSecrets, secrets: [] });
    local.deploy.mockRejectedValue(await failureOf("node migrate.js", { recorded: null }, 45, 3));
    const given = capture();
    expect(await deployCommand(deployArgs("--release-command", "node migrate.js", "--release-timeout", "45", "--yes"), given.io)).toBe(1);
    expect(retryLine(given.err)).toBe(`  ${BASE} --release-command '<corrected command>' --release-timeout 45`);
    local.deploy.mockRejectedValue(await failureOf("node migrate.js", {}, 45, 3));
    const repeated = capture();
    expect(await deployCommand(deployArgs("--yes"), repeated.io)).toBe(1);
    // Round 7 (S6): no --release-timeout was passed, so the retry carries none.
    expect(retryLine(repeated.err)).toBe(`  ${BASE} --release-command '<corrected command>'`);
    local.envOf.mockResolvedValue(recordedSecrets);
    local.env.mockRejectedValue(await failureOf("node migrate.js", {}, 60, 3));
    const env = capture();
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), env.io)).toBe(1);
    expect(retryLine(env.err)).toBe(`  omega deploy --local-docker --project ${root} --name sample --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>'`);
  });
});

describe("R6-TIMEOUT: a timeout's retry keeps the command, never carries --yes, and proposes a starting-point limit (round 8: ten times it, 300 to 3600)", () => {
  it("the walk's step 8: timed out after 3 s proposes --release-timeout 300, with the real command and no --yes", async () => {
    local.deploy.mockRejectedValue(await failureOf("sleep 60", {}, 3, null));
    const run = capture({ DB_PASSWORD: VALUE });
    expect(await deployCommand(deployArgs("--secret", "DB_PASSWORD", "--yes"), run.io)).toBe(1);
    // Round 7 (S6, S8): its own "Retry with a longer limit:" line, which keeps the dropped (proven) API_KEY.
    expect(retryLine(run.err)).toBe(`Retry with a longer limit: ${BASE} --secret API_KEY --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 300`);
  });

  it("ten times the old limit, at least 300, at most 3600; at 3600 the line says it is the most", async () => {
    local.envOf.mockResolvedValue({ ...recordedSecrets, secrets: [] });
    for (const [limit, proposed] of [[1, 300], [45, 450], [1000, 3600], [1800, 3600], [2500, 3600]] as const) {
      local.deploy.mockRejectedValue(await failureOf("sleep 99999", {}, limit, null));
      const run = capture();
      expect(await deployCommand(deployArgs("--yes"), run.io)).toBe(1);
      expect(retryLine(run.err), String(limit)).toBe(`Retry with a longer limit: ${BASE} --release-command 'sleep 99999' --release-timeout ${proposed}`);
    }
    local.deploy.mockRejectedValue(await failureOf("sleep 99999", {}, 3600, null));
    const most = capture();
    expect(await deployCommand(deployArgs("--yes"), most.io)).toBe(1);
    expect(retryLine(most.err)).toBe(`That is the most a release command may run; make the command finish sooner, then deploy again: ${BASE} --release-command 'sleep 99999' --release-timeout 3600`);
  });
});

describe("R6-IMAGE: a failed revision's image is kept only until the pruning rule removes it", () => {
  it("says it is kept for now, which deploy removes it, the rule, and teardown", async () => {
    local.envOf.mockResolvedValue({ ...recordedSecrets, secrets: [] });
    local.deploy.mockRejectedValue(await failureOf("sleep 60", {}, 3, null));
    const run = capture();
    expect(await deployCommand(deployArgs(), run.io)).toBe(1);
    // Round 11 (S8): the failure block is the cause plus the choices; the image's fate is shown by revisions ("image removed"), not here.
    expect(run.err.join("\n")).not.toContain("is kept for now");
    expect(run.err.join("\n")).not.toContain("is kept; teardown removes it.");
  });
});

describe("R6-STATUS: the last run names the later revisions that went live without it", () => {
  const COMMAND = "node scripts/migrate.mjs";
  const revision = (n: number, extra: Record<string, unknown> = {}) => ({ revision: n, image: `omega-deploy-ux:r${n}`, container: `c${n}`, createdAt: `2026-11-25T10:0${n}:00.000Z`,
    status: "replaced", bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), ...extra });
  const run = (n: number, at: string): LocalReleaseLog => ({ revision: n, exitCode: 0, timedOut: false, at, lines: [], seconds: 1.2, timeoutS: 100 });
  const recordOf = (revisions: object[], current: number) => ({ schema: "omega-local-deployment/1", name: "ux", current, revisions,
    release: { command: COMMAND, timeoutS: 100, recordedAt: "2026-11-25T10:02:00.000Z" } });
  const lastRunLine = (lines: readonly string[]) => lines.find((line) => line.trimStart().startsWith("Last run"));

  it("the walk's step 7: r3 an env change with --skip-release-command, r4 a scale", () => {
    const record = recordOf([revision(1), revision(2), revision(3, { change: "env", imageOf: 2 }), revision(4, { change: "scale", imageOf: 3, status: "live" })], 4);
    expect(lastRunLine(releaseStatusLines(record, "ux", () => run(2, "2026-11-25T10:02:30.000Z"))))
      .toBe("    Last run  r2: exit 0 in 1.2 s (r3 skipped: --skip-release-command; r4 skipped: scale)");
  });

  it("a rollback after the run is named; a failed revision and one before the run are not", () => {
    const record = recordOf([revision(1, { rolledBackAt: "2026-11-25T11:00:00.000Z", status: "live" }), revision(2), revision(3, { status: "failed", failure: "release command exit 3", change: "env", imageOf: 2 })], 1);
    expect(lastRunLine(releaseStatusLines(record, "ux", () => run(2, "2026-11-25T10:02:30.000Z")))).toBe("    Last run  r2: exit 0 in 1.2 s (r1 skipped: rollback)");
  });

  it("nothing after the run: no annotation", () => {
    const record = recordOf([revision(1), revision(2, { status: "live" })], 2);
    expect(lastRunLine(releaseStatusLines(record, "ux", () => run(2, "2026-11-25T10:02:30.000Z")))).toBe("    Last run  r2: exit 0 in 1.2 s");
  });

  it("many later revisions collapse into one short count with their reasons", () => {
    const record = recordOf([revision(1), revision(2), ...[3, 4, 5, 6, 7, 8, 9].map((n) => revision(n, { change: n % 2 === 0 ? "env" : "scale", imageOf: 2, ...(n === 9 ? { status: "live" } : {}) }))], 9);
    const line = lastRunLine(releaseStatusLines(record, "ux", () => run(2, "2026-11-25T10:02:30.000Z")))!;
    expect(line).toBe("    Last run  r2: exit 0 in 1.2 s (7 later revisions skipped: scale, --skip-release-command)");
  });
});
