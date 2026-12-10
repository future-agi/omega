// Release command round 7 (S6, S8), from the live walk, RED first.
// S6: a deploy that dropped a recorded secret (confirmed by --yes) printed a retry that, pasted, was refused (exit 2) for that secret,
// and it carried a --release-timeout the user never passed. The retry is now preceded by the secret step (export NAME, then
// --secret NAME), never carries --yes, and carries --release-timeout only when the failed invocation passed it. Withheld names
// (the record is not proven to be this machine's) are never printed: the lines say the retry asks first and how to keep them.
// S8: a timeout's raised limit is from the command's observed runtime (at least twice the limit, at most 3600), on its own line; the
// lines say the command was killed at the limit and a migration may be partly applied; a command that also timed out on the previous
// kept run of the deployment gets no raised limit, only "check it" and the release log.
// The deployer, localDockerEnv and the Docker half of the ownership proof are mocks; a project copy holds the record (its revision 4
// signed with withSecretsMac under the test setup's OMEGA_LOCAL_DEPLOY_KEY, so its secret names are proven) and the kept release logs;
// nothing talks to Docker.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSecretsMac, type LocalRevision } from "@omega/agent-server";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";
import { previousReleaseRun } from "./deploy-release.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), env: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // revisionNamesProvenHere as agent-server makes it (the revision's secrets MAC verifies under this user's key, from the test setup's
  // OMEGA_LOCAL_DEPLOY_KEY) with its Docker half (localDeploymentOwnedHere) a seam: `owned`, as in deploy-release-r4.test.ts.
  const revisionNamesProvenHere = async (options: { readonly projectRoot: string; readonly name: string; readonly revision: number }) => {
    const entry = actual.readLocalRecord(options.projectRoot, options.name)?.revisions.find((item) => item.revision === options.revision);
    return entry !== undefined && actual.revisionSecretsProven({ projectRoot: options.projectRoot, name: options.name, revision: entry }) && await local.owned(options) === true;
  };
  return { ...actual, deployLocalDocker: local.deploy, changeLocalDockerEnv: local.env, localDockerEnv: local.envOf, revisionNamesProvenHere };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "ux";
const DB_VALUE = "fake-db-password-r7-0001";
const API_VALUE = "fake-api-key-r7-0002";
let root: string, directory: string;

const failureOf = async (command: string, options: { readonly exitCode: number | null; readonly timeoutS: number; readonly seconds?: number; readonly recorded?: string | null; readonly revision?: number }) => {
  const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const revision = options.revision ?? 5;
  return new ReleaseCommandFailed(`Release command ${options.exitCode === null ? `timed out after ${options.timeoutS} s` : `failed (exit ${options.exitCode})`} for revision ${revision}; revision 4 keeps serving.`,
    { name: NAME, revision, image: `omega-deploy-ux:r${revision}`, exitCode: options.exitCode, timeoutS: options.timeoutS, output: [], command,
      ...(options.seconds === undefined ? {} : { seconds: options.seconds }), ...(Object.hasOwn(options, "recorded") ? { recorded: options.recorded } : {}) } as never);
};
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => `${out.join("\n")}\n${err.join("\n")}`,
    io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env, isTty: false } as never };
}
/** The record's live revision 4 recording `secrets`, signed as this machine writes it (withSecretsMac), and localDockerEnv answering for it. */
function live(secrets: readonly string[], extra: Record<string, unknown> = {}): void {
  const entry = { revision: 4, image: "i4", container: "omega-deploy-ux-r4", createdAt: "2026-11-01T00:00:00Z", status: "live",
    bundleSha256: "4".repeat(64), contentSha256: "c".repeat(64), environment: { env: {}, secrets: [...secrets] } } as unknown as LocalRevision;
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 18699, volume: "v",
    studio: false, current: 4, ...extra, revisions: [withSecretsMac(entry, root, NAME)] }));
  local.envOf.mockResolvedValue({ name: NAME, revision: 4, live: true, recorded: true, env: {}, secrets: [...secrets] });
}
const deployed = () => ({ name: NAME, revision: 6, previousRevision: 4, url: "http://127.0.0.1:18699", port: 18699, container: "omega-deploy-ux-r6",
  image: "omega-deploy-ux:r6", volume: "v", tokenFile: "/tmp/token", studioUrl: null, entries: [] });
/** A kept release run of `revision`, as the deployer writes it: its output, then the JSON trailer. */
function keepRun(revision: number, run: { readonly command: string; readonly exitCode: number | null; readonly timeoutS: number; readonly seconds: number }): void {
  writeFileSync(path.join(directory, `release-r${revision}.log`), `started\n${JSON.stringify({ release: { revision, exitCode: run.exitCode, timedOut: run.exitCode === null,
    at: `2026-11-25T10:0${revision}:00.000Z`, seconds: run.seconds, timeoutS: run.timeoutS, commandSha256: createHash("sha256").update(run.command, "utf8").digest("hex") } })}\n`);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r7-release-")));
  cpSync(FIXTURE, root, { recursive: true });
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true);
  live(["API_KEY", "DB_PASSWORD"]);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Shell words of a printed command: spaces separate words, '...' quotes a span, '\'' is a quote inside one. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = "", started = false, quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quoted) { if (char === "'") quoted = false; else word += char; continue; }
    if (char === "'") { quoted = true; started = true; } else if (char === "\\") { word += line[index += 1] ?? ""; started = true; }
    else if (char === " ") { if (started) words.push(word); word = ""; started = false; } else { word += char; started = true; }
  }
  expect(quoted, `unterminated quote in ${line}`).toBe(false);
  if (started) words.push(word);
  return words;
}
/** The printed deploy retry (on its own indented line, or after a label's colon), as the arguments after `omega deploy`. */
function printedRetry(err: readonly string[]): string[] {
  const line = err.find((item) => item.includes("omega deploy --local-docker"));
  expect(line, `a printed retry in ${JSON.stringify(err)}`).toBeDefined();
  const words = shellWords(line!.slice(line!.indexOf("omega deploy --local-docker")));
  expect(words.slice(0, 2)).toEqual(["omega", "deploy"]);
  return words.slice(2);
}
/** The printed exports, applied to an environment with fake values: the user's step before pasting the retry. */
function applyExports(err: readonly string[], env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const applied = { ...env };
  // Round 11 (S6): the names to export are in the lead-in ("To keep A and B (left out of this deploy), export ... in this shell first.").
  for (const line of err) {
    const names = /To keep (.+) \(left out of this deploy\), export (?:it|them) in this shell first\.$/u.exec(line)?.[1];
    for (const name of names?.split(/, | and /u) ?? []) applied[name] = API_VALUE;
  }
  return applied;
}
const WALK = (...rest: string[]) => ["--local-docker", "--project", root, "--name", NAME, "--port", "18699", "--secret", "DB_PASSWORD", ...rest];
const BASE = () => `omega deploy --local-docker --project ${root} --name ux --port 18699`;

describe("S6: the retry after a deploy that dropped a recorded secret deploys after the placeholder is filled", () => {
  it("the walk: a --yes deploy that dropped API_KEY prints the export first; the replayed retry is not refused and has no --yes or --release-timeout", async () => {
    local.deploy.mockRejectedValueOnce(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const failed = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--yes"), failed.io)).toBe(1);
    const retry = printedRetry(failed.err);
    // Fill the placeholder and apply the secret step before retrying.
    local.deploy.mockResolvedValueOnce(deployed());
    const replay = capture(applyExports(failed.err, { DB_PASSWORD: DB_VALUE }));
    const code = await deployCommand(retry.map((word) => word === "<corrected command>" ? "node migrate.js" : word), replay.io);
    expect(code, replay.err.join("\n")).not.toBe(2);
    expect(code, replay.err.join("\n")).toBe(0);
    expect(retry).not.toContain("--yes");
    expect(retry).not.toContain("--release-timeout");
    expect(local.deploy.mock.calls[1]![0]).toMatchObject({ secrets: expect.objectContaining({ API_KEY: API_VALUE, DB_PASSWORD: DB_VALUE }), releaseCommand: "node migrate.js" });
    expect(`${failed.all()}\n${replay.all()}`).not.toContain(DB_VALUE);
    expect(`${failed.all()}\n${replay.all()}`).not.toContain(API_VALUE);
  });

  it("the walk's lines: the secret step on its own lines, then the retry, then the way to drop it again", async () => {
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--yes"), run.io)).toBe(1);
    const at = run.err.indexOf("Fix the command, then deploy again. To keep API_KEY (left out of this deploy), export it in this shell first.");
    expect(at, run.err.join("\n")).toBeGreaterThanOrEqual(0);
    // Round 11 (S6): no export line with a placeholder value; the way to drop it again is a full command with --yes.
    expect(run.err.slice(at, at + 5)).toEqual(["Fix the command, then deploy again. To keep API_KEY (left out of this deploy), export it in this shell first.",
      "Put the corrected command in place of <corrected command> in this line (as printed, it is refused):", // round 9 (S6): the edit line comes first
      `  ${BASE()} --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>'`,
      "To deploy without API_KEY again instead, put the corrected command in place of <corrected command> in this line:",
      `  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>' --yes`]);
  });

  it("the way to drop it again, followed: the retry without --secret API_KEY and with --yes deploys without API_KEY", async () => {
    local.deploy.mockRejectedValueOnce(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const failed = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--yes"), failed.io)).toBe(1);
    // Round 11 (S6): the way to drop it again is printed as a full command (no --secret API_KEY, with --yes).
    const label = failed.err.indexOf("To deploy without API_KEY again instead, put the corrected command in place of <corrected command> in this line:");
    expect(label).toBeGreaterThanOrEqual(0);
    const dropped = printedRetry([failed.err[label + 1]!]).map((word) => word === "<corrected command>" ? "node migrate.js" : word);
    expect(dropped.at(-1)).toBe("--yes");
    // Only --yes added would still read API_KEY from the environment, which no export set: the --secret must go too.
    expect(parseDeployArgs(dropped, process.cwd(), { DB_PASSWORD: DB_VALUE })).toMatchObject({ secrets: ["DB_PASSWORD"], releaseCommand: "node migrate.js", yes: true });
    local.deploy.mockResolvedValueOnce(deployed());
    const replay = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(dropped, replay.io), replay.err.join("\n")).toBe(0);
    const sent = local.deploy.mock.calls[1]![0] as { readonly secrets: Record<string, string> };
    expect(sent.secrets).toMatchObject({ DB_PASSWORD: DB_VALUE });
    expect(Object.hasOwn(sent.secrets, "API_KEY")).toBe(false);
    expect(`${failed.all()}\n${replay.all()}`).not.toContain(DB_VALUE);
  });

  it("a deploy confirmed at the terminal (no --yes) gets the same secret step", async () => {
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const out: string[] = [], err: string[] = [];
    const io = { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: { DB_PASSWORD: DB_VALUE }, isTty: true, confirm: async () => true };
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3"), io as never)).toBe(1);
    expect(err).toContain("Fix the command, then deploy again. To keep API_KEY (left out of this deploy), export it in this shell first.");
    expect(err).toContain(`  ${BASE()} --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>'`);
  });

  it("two dropped names: one export each, both in the retry", async () => {
    live(["API_KEY", "B_TOKEN", "DB_PASSWORD"]);
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--yes"), run.io)).toBe(1);
    expect(run.err).toContain("Fix the command, then deploy again. To keep API_KEY and B_TOKEN (left out of this deploy), export them in this shell first.");
    expect(run.err.join("\n")).not.toContain("<value>");
    expect(run.err).toContain(`  ${BASE()} --secret API_KEY --secret B_TOKEN --secret DB_PASSWORD --release-command '<corrected command>'`);
    expect(run.err).toContain("To deploy without API_KEY and B_TOKEN again instead, put the corrected command in place of <corrected command> in this line:");
    expect(run.err).toContain(`  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>' --yes`);
  });

  it("a failed deploy that passed --release-timeout 120 keeps --release-timeout 120 in its retry", async () => {
    live(["DB_PASSWORD"]);
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 120, recorded: null }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--release-timeout", "120"), run.io)).toBe(1);
    expect(run.err).toContain(`  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>' --release-timeout 120`);
  });

  it("a repeated command that failed, with no --release-timeout given, retries with no --release-timeout", async () => {
    live(["DB_PASSWORD"]);
    local.deploy.mockRejectedValue(await failureOf("node migrate.js", { exitCode: 3, timeoutS: 45 }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK(), run.io)).toBe(1);
    expect(run.err).toContain(`  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>'`);
  });

  it("withheld names: no recorded name is printed; the lines say the retry asks first and how to keep them", async () => {
    local.owned.mockResolvedValue(false);
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--yes"), run.io)).toBe(1);
    expect(run.all()).not.toContain("API_KEY");
    expect(run.err).toContain(`  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>'`);
    expect(run.err).toContain("With the corrected command in place of <corrected command>, the retry asks first (without a terminal it refuses): revision 4 records secrets whose names are withheld " +
      "(the record is not proven to be this machine's). Add --secret NAME for each one to keep (export it first), or --yes to deploy without them.");
    expect(printedRetry(run.err)).not.toContain("--yes");
  });

  it("an env set's retry carries no --release-timeout the user did not pass", async () => {
    live(["API_KEY", "DB_PASSWORD"], { release: { command: "node migrate.js", timeoutS: 60, recordedAt: "2026-11-20T08:30:00.000Z" } });
    local.env.mockRejectedValue(await failureOf("node migrate.js", { exitCode: 3, timeoutS: 60 }));
    const run = capture();
    expect(await deployCommand(["env", "set", "--local-docker", "--project", root, "--name", NAME, "A=2", "--yes"], run.io)).toBe(1);
    expect(run.err).toContain(`  omega deploy --local-docker --project ${root} --name ux --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>'`);
    expect(printedRetry(run.err)).not.toContain("--release-timeout");
    // The fixed command, given without --release-timeout, runs at the default 300 s, not the recorded 60 s: the line after the retry says so.
    expect(run.err).toContain("The corrected command gets the default 300 s limit; add --release-timeout 60 to keep 60 s.");
  });
});

describe("an exit failure's retry without --release-timeout says the fixed command gets the default limit", () => {
  const NOTE = "The corrected command gets the default 300 s limit; add --release-timeout 900 to keep 900 s.";
  const failed = async (timeoutS: number, args: string[]) => {
    live(["DB_PASSWORD"]);
    local.deploy.mockRejectedValue(await failureOf("node migrate.js", { exitCode: 3, timeoutS }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(args, run.io)).toBe(1);
    return run.err;
  };

  it("a repeated command recorded at 900 s, no --release-timeout given: the note follows the retry", async () => {
    const err = await failed(900, WALK());
    const at = err.indexOf(`  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>'`);
    expect(at, err.join("\n")).toBeGreaterThanOrEqual(0);
    expect(err[at + 1]).toBe(NOTE); // round 9: the edit line is above the retry
    expect(printedRetry(err)).not.toContain("--release-timeout");
  });

  it("the note follows the secret step's last line when the deploy dropped a recorded secret", async () => {
    live(["API_KEY", "DB_PASSWORD"]);
    local.deploy.mockRejectedValue(await failureOf("node migrate.js", { exitCode: 3, timeoutS: 900 }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--yes"), run.io)).toBe(1);
    // Round 11 (S6): the way to drop it again is the label and its full command; the note follows that command.
    const at = run.err.indexOf("To deploy without API_KEY again instead, put the corrected command in place of <corrected command> in this line:");
    expect(at, run.err.join("\n")).toBeGreaterThanOrEqual(0);
    expect(run.err[at + 2]).toBe(NOTE);
  });

  it("no note when the failed run had the default 300 s", async () => {
    const err = await failed(300, WALK());
    expect(err).toContain(`  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>'`);
    expect(err.join("\n")).not.toContain("gets the default");
  });

  it("no note when the deploy passed --release-timeout: the retry carries it", async () => {
    const err = await failed(900, WALK("--release-command", "node migrate.js", "--release-timeout", "900"));
    expect(err).toContain(`  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>' --release-timeout 900`);
    expect(err.join("\n")).not.toContain("gets the default");
  });

  it("no note on a timeout: its retry names its limit", async () => {
    live(["DB_PASSWORD"]);
    local.deploy.mockRejectedValue(await failureOf("node migrate.js", { exitCode: null, timeoutS: 900, seconds: 900 }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK(), run.io)).toBe(1);
    expect(run.err.join("\n")).not.toContain("gets the default");
  });
});


describe("S8: a timeout's raised limit is from the observed runtime, and a second timeout is not raised again", () => {
  const timedOut = async (seconds: number | undefined, timeoutS: number, args: string[] = WALK("--yes"), command = "sleep 60") => {
    local.deploy.mockRejectedValue(await failureOf(command, { exitCode: null, timeoutS, ...(seconds === undefined ? {} : { seconds }) }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(args, run.io)).toBe(1);
    return run;
  };
  const raised = (err: readonly string[]) => err.filter((line) => line.startsWith("Retry with a longer limit: "));

  it("the walk's step 8: observed 3 s at a 3 s limit suggests 300 (round 8) on its own line, with the secret step before it", async () => {
    const { err } = await timedOut(3, 3);
    expect(raised(err)).toEqual([`Retry with a longer limit: ${BASE()} --secret API_KEY --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 300`]);
    const lead = "To keep API_KEY (left out of this deploy), export it in this shell first.";
    expect(err).toContain(lead);
    expect(err.indexOf(lead)).toBeLessThan(err.indexOf(raised(err)[0]!));
  });

  it("observed 50 s at a 10 s limit suggests 500; observed 3.2 s at 3 s suggests the default 300; no observed time falls back to the limit (round 8)", async () => {
    live(["DB_PASSWORD"]);
    expect(raised((await timedOut(50, 10)).err)).toEqual([`Retry with a longer limit: ${BASE()} --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 500`]);
    expect(raised((await timedOut(3.2, 3)).err)).toEqual([`Retry with a longer limit: ${BASE()} --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 300`]);
    expect(raised((await timedOut(undefined, 5)).err)).toEqual([`Retry with a longer limit: ${BASE()} --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 300`]);
  });

  it("a 2000 s limit suggests 3600, not 4000", async () => {
    live(["DB_PASSWORD"]);
    const { err } = await timedOut(2000.4, 2000);
    expect(raised(err)).toEqual([`Retry with a longer limit: ${BASE()} --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 3600`]);
    expect(err.join("\n")).not.toContain("--release-timeout 4000");
  });

  it("says the command was killed at the limit, that a migration may be partly applied, and how to make it finish sooner", async () => {
    const { err } = await timedOut(3, 3);
    // Round 11 (S8): the failure line names the limit; one warning line follows, then the release log and the retry.
    expect(err).toContain("Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.");
    expect(err.join("\n").match(/\b3 s\b/gu)?.length).toBe(1);
  });

  it("at 3600 s: the most a release command may run, with no retry that doubles", async () => {
    live(["DB_PASSWORD"]);
    const { err } = await timedOut(3600.2, 3600);
    expect(err).toContain(`That is the most a release command may run; make the command finish sooner, then deploy again: ${BASE()} --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 3600`);
    expect(raised(err)).toEqual([]);
    expect(err.join("\n")).not.toContain("--release-timeout 7200");
  });

  it("two consecutive timeouts of the same command: check it before raising the limit, and no raised-limit retry", async () => {
    keepRun(4, { command: "sleep 60", exitCode: null, timeoutS: 3, seconds: 3.1 });
    keepRun(5, { command: "sleep 60", exitCode: null, timeoutS: 6, seconds: 6.1 });
    const { err } = await timedOut(6.1, 6);
    expect(err).toContain("The command timed out twice (the run before had a 3 s limit); check it before raising the limit: omega deploy logs --local-docker --name ux --release");
    expect(err.join("\n")).not.toContain("before that");
    expect(raised(err)).toEqual([]);
    expect(err.join("\n")).not.toMatch(/--release-timeout 1[23]\b/u);
    expect(err).toContain("Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.");
  });

  it("two consecutive timeouts at the same limit say it once", async () => {
    keepRun(3, { command: "sleep 60", exitCode: null, timeoutS: 6, seconds: 6.2 });
    const { err } = await timedOut(6.1, 6);
    expect(err).toContain("The command timed out twice; check it before raising the limit: omega deploy logs --local-docker --name ux --release");
    expect(raised(err)).toEqual([]);
  });

  it("a previous run that succeeded, or of another command, still gets the raised limit", async () => {
    keepRun(4, { command: "sleep 60", exitCode: 0, timeoutS: 3, seconds: 1 });
    expect(raised((await timedOut(3, 3)).err)).toHaveLength(1);
    keepRun(4, { command: "sleep 1", exitCode: null, timeoutS: 3, seconds: 3 });
    expect(raised((await timedOut(3, 3)).err)).toHaveLength(1);
  });

  it("a previous timed-out run whose log names no command, or names another command, is not the same command: no 'twice'", async () => {
    // A log kept before the trailer named its command: the same trailer without commandSha256.
    writeFileSync(path.join(directory, "release-r4.log"), `started\n${JSON.stringify({ release: { revision: 4, exitCode: null, timedOut: true,
      at: "2026-11-25T10:04:00.000Z", seconds: 3.1, timeoutS: 3 } })}\n`);
    let err = (await timedOut(3, 3)).err;
    expect(err.join("\n")).not.toContain("twice");
    expect(raised(err)).toHaveLength(1);
    keepRun(4, { command: "sleep 1", exitCode: null, timeoutS: 3, seconds: 3.1 });
    err = (await timedOut(3, 3)).err;
    expect(err.join("\n")).not.toContain("twice");
    expect(raised(err)).toHaveLength(1);
  });

  it("the same command's earlier timeout counts past a newer run of another command (and past an unreadable log)", async () => {
    keepRun(2, { command: "sleep 60", exitCode: null, timeoutS: 3, seconds: 3.1 });
    keepRun(3, { command: "sleep 1", exitCode: null, timeoutS: 3, seconds: 3.1 });
    writeFileSync(path.join(directory, "release-r4.log"), "started\nno trailer\n");
    const { err } = await timedOut(6.1, 6);
    expect(err).toContain("The command timed out twice (the run before had a 3 s limit); check it before raising the limit: omega deploy logs --local-docker --name ux --release");
    expect(raised(err)).toEqual([]);
  });

  it("pasted, the raised-limit retry parses and parseDeployArgs accepts it", async () => {
    const { err } = await timedOut(3, 3);
    const line = raised(err)[0]!;
    const parsed = parseDeployArgs(shellWords(line.slice(line.indexOf("omega deploy ") + "omega deploy ".length)), process.cwd(), { DB_PASSWORD: DB_VALUE, API_KEY: API_VALUE });
    expect(parsed).toMatchObject({ target: "local-docker", name: NAME, projectPath: root, port: 18699, secrets: ["API_KEY", "DB_PASSWORD"], releaseCommand: "sleep 60", releaseTimeoutSeconds: 300, yes: false });
  });
});

describe("previousReleaseRun: the newest earlier kept run of the same command", () => {
  const sha = (command: string) => createHash("sha256").update(command, "utf8").digest("hex");
  const timeout = (command: string, revision = 5) => failureOf(command, { exitCode: null, timeoutS: 6, seconds: 6.1, revision });

  it("passes over a newer run of another command and an unreadable log, and returns the newest earlier run of this one", async () => {
    keepRun(1, { command: "sleep 60", exitCode: null, timeoutS: 2, seconds: 2.1 });
    keepRun(2, { command: "sleep 60", exitCode: 0, timeoutS: 3, seconds: 1 });
    keepRun(3, { command: "node other.js", exitCode: null, timeoutS: 3, seconds: 3.1 });
    writeFileSync(path.join(directory, "release-r4.log"), "started\n{\"release\":{\"revision\":4}}\n");
    keepRun(6, { command: "sleep 60", exitCode: null, timeoutS: 9, seconds: 9.1 }); // later than the failed revision 5: never taken
    expect(previousReleaseRun(await timeout("sleep 60"), root)).toMatchObject({ revision: 2, exitCode: 0, timeoutS: 3, commandSha256: sha("sleep 60") });
    expect(previousReleaseRun(await timeout("node other.js"), root)).toMatchObject({ revision: 3, exitCode: null, commandSha256: sha("node other.js") });
  });

  it("undefined when only other commands' runs, or runs that name no command, were kept", async () => {
    keepRun(3, { command: "node other.js", exitCode: null, timeoutS: 3, seconds: 3.1 });
    writeFileSync(path.join(directory, "release-r4.log"), `started\n${JSON.stringify({ release: { revision: 4, exitCode: null, timedOut: true, at: "2026-11-25T10:04:00.000Z", seconds: 3.1, timeoutS: 3 } })}\n`);
    expect(previousReleaseRun(await timeout("sleep 60"), root)).toBeUndefined();
  });

  it("undefined for an exit failure, a failure that names no command, and a deployment with no kept logs", async () => {
    keepRun(4, { command: "sleep 60", exitCode: null, timeoutS: 3, seconds: 3.1 });
    expect(previousReleaseRun(await failureOf("sleep 60", { exitCode: 3, timeoutS: 3 }), root)).toBeUndefined();
    const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    const unnamed = new ReleaseCommandFailed("Release command timed out after 6 s for revision 5; revision 4 keeps serving.",
      { name: NAME, revision: 5, image: "omega-deploy-ux:r5", exitCode: null, timeoutS: 6, output: [] } as never);
    expect(previousReleaseRun(unnamed, root)).toBeUndefined();
    rmSync(directory, { recursive: true, force: true });
    expect(previousReleaseRun(await timeout("sleep 60"), root)).toBeUndefined();
  });
});
