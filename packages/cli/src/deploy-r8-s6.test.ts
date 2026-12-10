// Release command round 8 (S6), RED first.
// After a failed release command the retry carries --release-command '<corrected command>' instead of the failed command.
// An unfilled placeholder is refused with exit 2 before anything is built. A dropped secret already set in the shell needs no export.
// The deployer, localDockerEnv and the Docker half of the ownership proof are mocks, as in deploy-r7-release.test.ts; nothing talks to Docker.
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSecretsMac, type LocalRevision } from "@omega/agent-server";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), env: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const revisionNamesProvenHere = async (options: { readonly projectRoot: string; readonly name: string; readonly revision: number }) => {
    const entry = actual.readLocalRecord(options.projectRoot, options.name)?.revisions.find((item) => item.revision === options.revision);
    return entry !== undefined && actual.revisionSecretsProven({ projectRoot: options.projectRoot, name: options.name, revision: entry }) && await local.owned(options) === true;
  };
  return { ...actual, deployLocalDocker: local.deploy, changeLocalDockerEnv: local.env, localDockerEnv: local.envOf, revisionNamesProvenHere };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "ux";
const DB_VALUE = "fake-db-password-r8-0001";
const API_VALUE = "fake-api-key-r8-0002";
let root: string, directory: string;

const failureOf = async (command: string, options: { readonly exitCode: number | null; readonly timeoutS: number; readonly recorded?: string | null }) => {
  const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return new ReleaseCommandFailed(`Release command failed (exit ${options.exitCode}) for revision 5; revision 4 keeps serving.`,
    { name: NAME, revision: 5, image: "omega-deploy-ux:r5", exitCode: options.exitCode, timeoutS: options.timeoutS, output: [], command,
      ...(Object.hasOwn(options, "recorded") ? { recorded: options.recorded } : {}) } as never);
};
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => `${out.join("\n")}\n${err.join("\n")}`,
    io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env, isTty: false } as never };
}
function live(secrets: readonly string[]): void {
  const entry = { revision: 4, image: "i4", container: "omega-deploy-ux-r4", createdAt: "2026-11-01T00:00:00Z", status: "live",
    bundleSha256: "4".repeat(64), contentSha256: "c".repeat(64), environment: { env: {}, secrets: [...secrets] } } as unknown as LocalRevision;
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 18699, volume: "v",
    studio: false, current: 4, revisions: [withSecretsMac(entry, root, NAME)] }));
  local.envOf.mockResolvedValue({ name: NAME, revision: 4, live: true, recorded: true, env: {}, secrets: [...secrets] });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r8-s6-")));
  cpSync(FIXTURE, root, { recursive: true });
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true);
  live(["API_KEY", "DB_PASSWORD"]);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const WALK = (...rest: string[]) => ["--local-docker", "--project", root, "--name", NAME, "--port", "18699", "--secret", "DB_PASSWORD", ...rest];
const BASE = () => `omega deploy --local-docker --project ${root} --name ux --port 18699`;
const EDIT_LINE = "Put the corrected command in place of <corrected command> in this line (as printed, it is refused):";

describe("S6: the retry after a failed release command uses a placeholder", () => {
  it("the printed retry uses a shell-quoted placeholder instead of the failed command", async () => {
    live(["DB_PASSWORD"]);
    local.deploy.mockRejectedValue(await failureOf("echo it's boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo it's boom; exit 3"), run.io)).toBe(1);
    const at = run.err.findIndex((line) => line.includes(`${BASE()} --secret DB_PASSWORD --release-command`));
    expect(at, run.err.join("\n")).toBeGreaterThanOrEqual(0);
    expect(run.err[at]).toBe(`  ${BASE()} --secret DB_PASSWORD --release-command '<corrected command>'`);
    expect(run.err[at - 1]).toBe(`Fix the command, then deploy again. ${EDIT_LINE}`);
    expect(run.all()).not.toContain(DB_VALUE);
  });

  it("with a dropped secret, the retry names the secret and follows the placeholder instruction", async () => {
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--yes"), run.io)).toBe(1);
    const retry = `  ${BASE()} --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>'`;
    expect(run.err, run.err.join("\n")).toContain(retry);
    expect(run.err[run.err.indexOf(retry) - 1]).toBe(EDIT_LINE);
  });
});

describe("S6: an unfilled placeholder as --release-command is refused before anything is built", () => {
  it("--release-command '<corrected command>' exits 2 without calling the deployer", async () => {
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "<corrected command>"), run.io)).toBe(2);
    expect(local.deploy).not.toHaveBeenCalled();
    expect(run.err.join("\n")).toMatch(/placeholder/u);
  });

  it("the parse layer refuses a placeholder anywhere in the command; a real redirect with spaces is accepted", () => {
    expect(() => parseDeployArgs(WALK("--release-command", "npm run <the same command>"), process.cwd(), { DB_PASSWORD: DB_VALUE })).toThrow(/placeholder/u);
    expect(parseDeployArgs(WALK("--release-command", "sort < in.txt > out.txt"), process.cwd(), { DB_PASSWORD: DB_VALUE })).toMatchObject({ releaseCommand: "sort < in.txt > out.txt" });
  });

  it("real shell with tight redirects, heredocs or literal tags is accepted; a lone <word> is refused", () => {
    for (const command of ["sort <in.txt >out.txt", "cmd <input >output 2>&1", "psql <<EOF >/tmp/out", "sort <file>out", "echo \"<html>\" > index.html", "sed -i s/<br>//g f"]) {
      expect(parseDeployArgs(WALK("--release-command", command), process.cwd(), { DB_PASSWORD: DB_VALUE })).toMatchObject({ releaseCommand: command });
    }
    expect(() => parseDeployArgs(WALK("--release-command", "<command>"), process.cwd(), { DB_PASSWORD: DB_VALUE })).toThrow(/placeholder/u);
  });
});

describe("S6: a dropped secret that is already set in the shell gets no export line", () => {
  it("API_KEY set in the environment: a status line outside the paste block, no export of '<value>'", async () => {
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const run = capture({ DB_PASSWORD: DB_VALUE, API_KEY: API_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--yes"), run.io)).toBe(1);
    // Round 11 (S6): a name already set gets no line at all; the retry passes it and a second full command deploys without it.
    expect(run.err.join("\n"), run.err.join("\n")).not.toContain("nothing to do");
    expect(run.err.some((line) => /export API_KEY|export it/u.test(line))).toBe(false);
    expect(run.all()).not.toContain(API_VALUE);
    expect(run.all()).not.toContain(DB_VALUE);
  });

  it("API_KEY not set: the export line is still printed", async () => {
    local.deploy.mockRejectedValue(await failureOf("echo boom; exit 3", { exitCode: 3, timeoutS: 300, recorded: null }));
    const run = capture({ DB_PASSWORD: DB_VALUE });
    expect(await deployCommand(WALK("--release-command", "echo boom; exit 3", "--yes"), run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("To keep API_KEY (left out of this deploy), export it in this shell first.");
    expect(run.err.join("\n")).not.toContain("<value>");
    expect(run.err.join("\n")).not.toContain("already set in this shell");
  });
});
