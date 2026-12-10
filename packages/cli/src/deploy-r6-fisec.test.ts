// fi-security's ACK of the ldstack7 START 8789df52 (three P3s, RED first):
//  - F1: the dropped-secret pre-check of a local deploy counted only --secret and --env-file names, so a secret the project's
//    langgraph.json env file sends again was reported as dropped (a false refusal). The names that file sends count too, unless
//    --no-project-env leaves the file out.
//  - F2: the deploy summary's Left out line lost the dotenv reasons (a root .env that was not sent, or one --env-file sent) when the
//    release-summary change was composed; it says them again.
//  - F3: the printed release retry left out --no-project-env, so a pasted retry would send the project env file's secrets the original
//    withheld; the retry carries it.
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, deployLocalDocker: local.deploy, localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
let root: string, project: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r6-fisec-cli-")));
  project = path.join(root, "project");
  cpSync(FIXTURE, project, { recursive: true });
  local.deploy.mockReset(); local.envOf.mockReset(); local.owned.mockReset(); local.owned.mockResolvedValue(true);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env, isTty: false } };
}

/** The project's langgraph.json names an env file of secret values (fi-sec ruling (a)). Values are synthetic. */
function withEnvFile(lines: string): void {
  writeFileSync(path.join(project, "langgraph.json"), JSON.stringify({ env: ".env" }));
  writeFileSync(path.join(project, ".env"), lines);
}

const failure = async (command: string) => {
  const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return new ReleaseCommandFailed("Release command failed (exit 3, it printed nothing) for revision 3; revision 2 keeps serving.",
    { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode: 3, timeoutS: 60, output: [], command } as never);
};

function deployed(excluded: readonly { path: string; reason: string }[]) {
  return {
    name: NAME, revision: 1, previousRevision: null, url: "http://127.0.0.1:18699", port: 18699, container: `omega-deploy-${NAME}-r1`,
    image: `omega-deploy-${NAME}:r1`, volume: `omega-deploy-${NAME}-data`, tokenFile: path.join(project, ".omega", "deploy", "local", NAME, "token"),
    studioUrl: null, runtimeImage: "omega-serve-runtime:local", runtimeBuilt: false, entries: [],
    sbom: { sha256: "b".repeat(64), runtimePackages: 1, projectPackages: 0 }, dependencies: null,
    bundle: { sha256: "a".repeat(64), contentSha256: "c".repeat(64), excluded, files: 4 }
  };
}

describe("F1: a secret the langgraph.json env file sends again is not reported as dropped", () => {
  const live = { live: true, recorded: true, revision: 2, secrets: ["API_KEY"], env: {} };

  it("a plain deploy whose project env file holds the recorded secret is not refused and sends it", async () => {
    withEnvFile("API_KEY=project-file-walk-value\n");
    local.envOf.mockResolvedValue(live);
    local.deploy.mockResolvedValue(deployed([{ path: ".env", reason: "env file" }]));
    const run = capture();
    const code = await deployCommand(["--local-docker", "--project", project, "--name", NAME], run.io);
    expect(run.err.join("\n")).not.toContain("does not pass");
    expect(code, JSON.stringify(run.err)).toBe(0);
    expect(local.deploy).toHaveBeenCalledTimes(1);
    expect(Object.keys(local.deploy.mock.calls[0]![0].secrets ?? {})).toContain("API_KEY");
    expect([...run.out, ...run.err].join("\n")).not.toContain("project-file-walk-value");
  });

  it("with --no-project-env the file is not read, so the recorded secret is dropped and the deploy still asks", async () => {
    withEnvFile("API_KEY=project-file-walk-value\n");
    local.envOf.mockResolvedValue(live);
    local.deploy.mockResolvedValue(deployed([]));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", project, "--name", NAME, "--no-project-env"], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("has a secret this deploy does not pass: API_KEY");
    expect(local.deploy).not.toHaveBeenCalled();
  });
});

describe("F2: the deploy summary's Left out line says what became of the root .env", () => {
  it("a root .env nothing names is shown as not sent, with the flag that sends it", async () => {
    writeFileSync(path.join(project, ".env"), "LOCAL_ONLY=walk-value\n");
    local.envOf.mockResolvedValue(undefined);
    local.deploy.mockResolvedValue(deployed([{ path: ".env", reason: "env file" }]));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", project, "--name", NAME], run.io)).toBe(0);
    const left = run.out.find((line) => line.trimStart().startsWith("Left out"));
    expect(left, JSON.stringify(run.out)).toBe("  Left out        .env (may hold secrets; not sent: pass --env-file .env to send its values)");
  });

  it("a root .env sent with --env-file is shown as sent as secrets, not bundled", async () => {
    writeFileSync(path.join(project, ".env"), "LOCAL_ONLY=walk-value\n");
    local.envOf.mockResolvedValue(undefined);
    local.deploy.mockResolvedValue(deployed([{ path: ".env", reason: "env file" }]));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", project, "--name", NAME, "--env-file", path.join(project, ".env")], run.io)).toBe(0);
    const left = run.out.find((line) => line.trimStart().startsWith("Left out"));
    expect(left, JSON.stringify(run.out)).toBe("  Left out        .env (sent as secrets by --env-file, not bundled)");
  });
});

describe("F3: the printed release retry keeps --no-project-env", () => {
  it("a --no-project-env deploy whose release command fails prints a retry that still leaves the project env out", async () => {
    withEnvFile("API_KEY=project-file-walk-value\n");
    local.envOf.mockResolvedValue(undefined);
    local.deploy.mockRejectedValue(await failure("echo boom; exit 3"));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", project, "--name", NAME, "--no-project-env", "--release-command", "echo boom; exit 3"], run.io)).toBe(1);
    const retry = run.err.find((line) => line.startsWith("  omega deploy --local-docker") /* round 9: the retry is on its own line */);
    expect(retry, JSON.stringify(run.err)).toBeDefined();
    expect(retry).toContain(" --no-project-env");
    expect(run.err.join("\n")).not.toContain("project-file-walk-value");
  });

  it("a deploy that reads the project env prints no --no-project-env in its retry", async () => {
    withEnvFile("API_KEY=project-file-walk-value\n");
    local.envOf.mockResolvedValue(undefined);
    local.deploy.mockRejectedValue(await failure("echo boom; exit 3"));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", project, "--name", NAME, "--release-command", "echo boom; exit 3"], run.io)).toBe(1);
    const retry = run.err.find((line) => line.startsWith("  omega deploy --local-docker") /* round 9: the retry is on its own line */);
    expect(retry, JSON.stringify(run.err)).toBeDefined();
    expect(retry).not.toContain("--no-project-env");
  });

  it("a --reset-settings deploy whose release command fails prints a retry that drops the env-set settings again", async () => {
    local.envOf.mockResolvedValue(undefined);
    local.deploy.mockRejectedValue(await failure("echo boom; exit 3"));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", project, "--name", NAME, "--reset-settings", "--release-command", "echo boom; exit 3"], run.io)).toBe(1);
    const retry = run.err.find((line) => line.startsWith("  omega deploy --local-docker") /* round 9: the retry is on its own line */);
    expect(retry, JSON.stringify(run.err)).toBeDefined();
    expect(retry).toContain(" --reset-settings");
  });
});
