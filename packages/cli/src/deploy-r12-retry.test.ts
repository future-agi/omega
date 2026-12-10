import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ReleaseCommandFailed, withSecretsMac, type LocalRevision } from "@omega/agent-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), change: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/agent-server")>(),
  deployLocalDocker: local.deploy, changeLocalDockerEnv: local.change,
  localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const BASE = "omega deploy --local-docker --name ux --port 18699";
const BAD = "echo boom; exit 3", RECORDED = "echo migrating; sleep 1", REPLACEMENT = "echo retry; true";
const PLACEHOLDER = "<corrected command>";
const ENV = { API_KEY: "fake-api-value-for-r12", DB_PASSWORD: "fake-db-value-for-r12" };
const HEADLINE = "Release command failed (exit 3) for revision 5; revision 4 keeps serving.";
const PREFIX = ["--local-docker", "--name", "ux", "--port", "18699"];
let root: string;

async function recordRelease(command: string | null): Promise<void> {
  const directory = path.join(root, ".omega", "deploy", "local", "ux");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const live = withSecretsMac({ revision: 4, image: "omega-deploy-ux:r4", container: "omega-deploy-ux-r4",
    createdAt: "2026-11-01T00:00:00.000Z", status: "live", bundleSha256: "4".repeat(64), contentSha256: "c".repeat(64),
    environment: { env: {}, secrets: Object.keys(ENV) } } as LocalRevision, root, "ux");
  await writeFile(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "ux",
    prefix: "omega-deploy", port: 18699, volume: "v", studio: false, current: 4, revisions: [live],
    ...(command === null ? {} : { release: { command, timeoutS: 300, recordedAt: live.createdAt } }) }));
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r12-retry-")));
  await cp(FIXTURE, root, { recursive: true });
  await recordRelease(RECORDED);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true);
  local.envOf.mockResolvedValue({ name: "ux", revision: 4, live: true, recorded: true, env: {}, secrets: Object.keys(ENV) });
  local.deploy.mockResolvedValue({ name: "ux", revision: 6, previousRevision: 4, url: "http://127.0.0.1:18699", port: 18699,
    container: "omega-deploy-ux-r6", image: "omega-deploy-ux:r6", volume: "v", tokenFile: "/tmp/token", studioUrl: null, entries: [] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function run(args: readonly string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(args, { print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: ENV, isTty: false });
  for (const secret of Object.values(ENV)) expect([...out, ...err].join("\n")).not.toContain(secret);
  return { code, err };
}

function failure(command: string, metadata: Partial<ReleaseCommandFailed["release"]> = {}) {
  return new ReleaseCommandFailed(HEADLINE, { name: "ux", revision: 5, image: "omega-deploy-ux:r5", exitCode: 3, timeoutS: 300,
    output: ["boom"], streamed: true, command, ...metadata });
}

async function walk() {
  local.deploy.mockRejectedValueOnce(failure(BAD, { recorded: RECORDED }));
  const result = await run([...PREFIX, "--secret", "DB_PASSWORD", "--release-command", BAD, "--yes"]);
  expect(result.code).toBe(1);
  return result.err;
}

function printedArgs(lines: readonly string[]): string[][] {
  return lines.filter((line) => line.startsWith("  omega deploy --local-docker ")).map((line) => {
    const words = [...line.trim().matchAll(/'([^']*)'|([^\s'\\]+)/gu)];
    expect(words.map(([token]) => token).join(" ")).toBe(line.trim());
    expect(words.slice(0, 2).map(([token]) => token)).toEqual(["omega", "deploy"]);
    return words.slice(2).map(([, quoted, bare]) => (quoted ?? bare)!);
  });
}

it("prints the walk's step 6 failure block with both templates and the recorded-command alternative", async () => {
  const lines = await walk();
  // The mock skips the build progress warning, so the CLI adds a dropped-secret footer after the failure block.
  expect(lines.pop()).toBe("Not passed to this deploy: API_KEY (a secret of revision 4). Pass --secret API_KEY to keep it.");
  expect(lines).toEqual([
    HEADLINE,
    "Its output is above; omega deploy logs --local-docker --name ux --release keeps it.",
    "Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):",
    `  ${BASE} --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>'`,
    "To deploy with the recorded release command (echo migrating; sleep 1) instead:",
    `  ${BASE} --secret API_KEY --secret DB_PASSWORD`,
    "To deploy without API_KEY again instead, put the corrected command in place of <corrected command> in this line:",
    `  ${BASE} --secret DB_PASSWORD --release-command '<corrected command>' --yes`
  ]);
});

it("refuses both pasted correction templates before calling the deployer", async () => {
  const retries = printedArgs(await walk()).filter((args) => args.includes("--release-command"));
  expect(retries).toHaveLength(2);
  local.deploy.mockClear();
  for (const args of retries) {
    expect(await run(args)).toEqual({ code: 2, err: [
      "--release-command contains <corrected command>, an unfilled placeholder; put the real command in its place."
    ] });
    expect(local.deploy).not.toHaveBeenCalled();
  }
});

it("deploys both completed correction templates with their respective secrets and confirmation flags", async () => {
  const retries = printedArgs(await walk()).filter((args) => args.includes("--release-command"));
  expect(retries).toHaveLength(2);
  local.deploy.mockClear();
  for (const [index, retry] of retries.entries()) {
    const without = index === 1;
    const secrets = without ? { DB_PASSWORD: ENV.DB_PASSWORD } : ENV;
    const args = retry.map((word) => word === PLACEHOLDER ? REPLACEMENT : word);
    expect(parseDeployArgs(args, root, ENV)).toMatchObject({ secrets: Object.keys(secrets), yes: without });
    expect((await run(args)).code).toBe(0);
    expect(local.deploy.mock.calls[index]?.[0]).toMatchObject({ releaseCommand: REPLACEMENT, secrets });
    expect(local.deploy.mock.calls[index]?.[0].secrets).toEqual(secrets);
  }
  expect(local.deploy).toHaveBeenCalledTimes(2);
});

it("deploys the pasted recorded-command alternative without release overrides or confirmation", async () => {
  const retries = printedArgs(await walk()).filter((args) => !args.includes("--release-command"));
  expect(retries).toHaveLength(1);
  const [args] = retries;
  expect(args).toEqual([...PREFIX, "--secret", "API_KEY", "--secret", "DB_PASSWORD"]);
  expect((await run(args!)).code).toBe(0);
  const options = local.deploy.mock.calls[1]?.[0];
  expect(options).toMatchObject({ name: "ux", port: 18699, secrets: ENV });
  expect(options).not.toHaveProperty("releaseCommand");
  expect(options).not.toHaveProperty("releaseTimeoutS");
});

it.each([
  { kind: "nothing is recorded", command: BAD, recorded: null, explicit: true },
  { kind: "the recorded command was repeated", command: RECORDED, explicit: false },
  { kind: "the given command matches the recorded command", command: RECORDED, recorded: RECORDED, explicit: true }
])("omits the recorded-command alternative when $kind", async ({ command, recorded, explicit }) => {
  if (recorded === null) await recordRelease(null);
  local.deploy.mockRejectedValueOnce(failure(command, recorded === undefined ? {} : { recorded }));
  const { code, err } = await run([...PREFIX, "--secret", "API_KEY", "--secret", "DB_PASSWORD", ...(explicit ? ["--release-command", command] : [])]);
  expect(code).toBe(1);
  expect(printedArgs(err)).toEqual([[...PREFIX, "--secret", "API_KEY", "--secret", "DB_PASSWORD", "--release-command", PLACEHOLDER]]);
  expect(err.join("\n")).not.toContain("To deploy with the recorded release command");
});

it("masks and display-escapes the recorded command and omits the failed attempt's timeout from its alternative", async () => {
  local.deploy.mockRejectedValueOnce(failure(BAD, { timeoutS: 45, recorded: `echo ${ENV.API_KEY}\nsleep 1` }));
  const { code, err } = await run([...PREFIX, "--prefix", "custom", "--no-studio", "--secret", "API_KEY", "--secret", "DB_PASSWORD",
    "--release-command", BAD, "--release-timeout", "45", "--yes"]);
  expect(code).toBe(1);
  expect(err.slice(-2)).toEqual([
    "To deploy with the recorded release command (echo [redacted]\\u000asleep 1) instead:",
    "  omega deploy --local-docker --name ux --prefix custom --port 18699 --no-studio --secret API_KEY --secret DB_PASSWORD"
  ]);
});

it("uses a correction placeholder in the deploy retry after env set fails", async () => {
  local.change.mockRejectedValueOnce(failure(RECORDED));
  const { code, err } = await run(["env", "set", "FEATURE=1", "--local-docker", "--name", "ux", "--secret", "API_KEY", "--secret", "DB_PASSWORD", "--yes"]);
  expect(code).toBe(1);
  expect(local.change).toHaveBeenCalledOnce();
  expect(printedArgs(err)).toEqual([["--local-docker", "--name", "ux", "--secret", "API_KEY", "--secret", "DB_PASSWORD", "--release-command", PLACEHOLDER]]);
  expect(err.at(-1)).toBe("Or make this change without it: repeat it with --skip-release-command.");
});

it("keeps the attempted command in the timeout retry with a longer limit", async () => {
  local.deploy.mockRejectedValueOnce(new ReleaseCommandFailed("Release command timed out after 3 s (it printed nothing) for revision 5; revision 4 keeps serving.", {
    name: "ux", revision: 5, image: "omega-deploy-ux:r5", exitCode: null, timeoutS: 3, output: [], command: "sleep 60", recorded: RECORDED
  }));
  const { code, err } = await run([...PREFIX, "--secret", "API_KEY", "--secret", "DB_PASSWORD", "--release-command", "sleep 60", "--release-timeout", "3"]);
  expect(code).toBe(1);
  expect(err.at(-1)).toBe(`Retry with a longer limit: ${BASE} --secret API_KEY --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 300`);
  expect(err.join("\n")).not.toContain(PLACEHOLDER);
});
