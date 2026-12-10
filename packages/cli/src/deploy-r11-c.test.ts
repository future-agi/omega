// Round 11, group C (RED first). S15 help: `omega deploy env --help` is the local Docker page (local usage, local flags and a pointer
// to the control-plane page) and `omega deploy env --control-plane --help` is the control-plane page, so no flag is listed where it is
// not taken; no deploy help page carries changelog prose. `env unset --secret NAME` has one meaning on both targets: drop the secret
// NAME (locally the secrets that stay are read from this shell's environment, as for any recorded secret not given), so the env set
// To undo prints no --secret flags. The teardown preview's --keep-data line names what --keep-data keeps (images too) and names the
// untagged image by short id. S16: status and revisions say "not found" in one wording that names only flags they take. The
// deployer is a synthetic seam; nothing here talks to Docker.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";

const seam = vi.hoisted(() => ({ change: vi.fn(), proven: vi.fn(), preview: vi.fn(), teardown: vi.fn(), status: vi.fn(), revisions: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true,
  changeLocalDockerEnv: seam.change, revisionNamesProvenHere: seam.proven, previewTeardownLocalDocker: seam.preview, teardownLocalDocker: seam.teardown,
  localDockerStatus: seam.status, localDockerRevisions: seam.revisions
}));

let root = "";
const environment = (env: Record<string, string>, secrets: string[] = []) => ({ environment: { env, secrets } });
const revision = (n: number, status: string, extra: object = {}) => ({ revision: n, image: `omega-deploy-sample:r${n}`, container: `omega-deploy-sample-r${n}`,
  bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: "2026-11-01T00:00:00Z", status, ...environment({ LOG_LEVEL: "debug" }, ["API_KEY", "DB_PASSWORD"]), ...extra });
function writeRecord(revisions: object[]) {
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123,
    volume: "omega-deploy-sample-data", studio: false, current: 3, revisions }));
}
const changed = { name: "sample", revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3", image: "omega-deploy-sample:r3" };

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r11-c-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
  seam.change.mockResolvedValue(changed);
  writeRecord([revision(1, "replaced"), revision(2, "replaced"), revision(3, "live")]);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function help(args: readonly string[]): Promise<string> {
  const run = capture();
  expect(await deployCommand([...args], run.io), args.join(" ")).toBe(0);
  return run.out.join("\n");
}
/** The flag names a page's Usage and Flags sections list (not its prose or pointer lines). */
function listedFlags(page: string): Set<string> {
  const lines = page.split("\n");
  const section = (title: RegExp) => { const start = lines.findIndex((line) => title.test(line)); if (start < 0) return []; const end = lines.indexOf("", start); return lines.slice(start + 1, end < 0 ? undefined : end); };
  const usage = section(/^Usage:$/u), flags = section(/^Flags/u).map((line) => line.trim().split(/\s{2,}/u)[0]!);
  return new Set([...usage, ...flags].join(" ").match(/--[a-z][a-z-]*/gu) ?? []);
}
const CONTROL_PLANE_ONLY = ["--control-plane", "--token-file", "--region", "--idempotency-key", "--out", "--env-file"];
const LOCAL_ONLY = ["--local-docker", "--prefix", "--skip-release-command", "--revision", "--timeout"];

describe("R11 C item 1: env --help is split by target", () => {
  it("R11-C-ENV-LOCAL-PAGE: omega deploy env --help lists only local Docker flags, and points at the control-plane page", async () => {
    const page = await help(["env", "--help"]);
    const flags = listedFlags(page);
    for (const flag of CONTROL_PLANE_ONLY) expect([...flags], flag).not.toContain(flag);
    for (const flag of ["--local-docker", "--prefix", "--skip-release-command", "--secret", "--yes"]) expect([...flags], flag).toContain(flag);
    expect(page).not.toMatch(/env pull/u);
    expect(page).toContain("With --control-plane: omega deploy env --control-plane --help");
    expect(await help(["env", "list", "--help"])).toBe(page);
  });

  it("R11-C-ENV-CP-PAGE: omega deploy env --control-plane --help lists only control-plane flags, and points back at the local page", async () => {
    const page = await help(["env", "--control-plane", "--help"]);
    const flags = listedFlags(page);
    for (const flag of LOCAL_ONLY) expect([...flags], flag).not.toContain(flag);
    for (const flag of ["--control-plane", "--token-file", "--idempotency-key", "--out", "--env-file", "--secret"]) expect([...flags], flag).toContain(flag);
    expect(page).toMatch(/omega deploy env pull --control-plane/u);
    expect(page).toContain("With --local-docker: omega deploy env --help");
    // pull is control-plane only: its help is this page; a verb with --control-plane gets this page, not the local verb page.
    expect(await help(["env", "pull", "--help"])).toBe(page);
    expect(await help(["env", "set", "--control-plane", "--help"])).toBe(page);
  });
});

const CHANGELOG = /\b(now|previously|no longer|fixed|never|always|hosted|older|used to|changed)\b/iu;
describe("R11 C item 2: no changelog prose in deploy help", () => {
  it.each([["--help"], ["--local-docker", "--help"], ["env", "--help"], ["env", "--control-plane", "--help"], ["env", "set", "--help"], ["env", "unset", "--help"],
    ["scale", "--help"], ["rollback", "--help"], ["teardown", "--help"]].map((args) => [args.join(" "), args] as const))("R11-C-NO-CHANGELOG: omega deploy %s has no changelog words", async (_label, args) => {
    const page = await help(args);
    expect(page.split("\n").filter((line) => CHANGELOG.test(line)), args.join(" ")).toEqual([]);
  });

  it("R11-C-NO-CHANGELOG-FULL: the full reference says what --env-file reads, not what it reads differently from before", async () => {
    const page = await help(["--help", "--all"]);
    expect(page).not.toMatch(/now unescapes|an older double-quoted|no longer/u);
  });
});

describe("R11 C item 3: env unset --secret NAME drops NAME on both targets", () => {
  it("R11-C-UNSET-PARSE: a local env unset --secret NAME is the same as the positional NAME", () => {
    const parsed = parseDeployArgs(["env", "unset", "--local-docker", "--project", root, "--name", "sample", "--secret", "API_KEY", "--yes"], root, {});
    expect(parsed.envUnset).toEqual(["API_KEY"]);
    expect(parsed.secrets).toEqual([]);
  });

  it("R11-C-UNSET-DROPS: env unset --local-docker --secret API_KEY drops API_KEY without reading it; the secret that stays comes from the environment", async () => {
    const run = capture({ DB_PASSWORD: "db-value-not-printed" });
    expect(await deployCommand(["env", "unset", "--local-docker", "--project", root, "--name", "sample", "--secret", "API_KEY", "--yes"], run.io)).toBe(0);
    expect(seam.change).toHaveBeenCalledTimes(1);
    const call = seam.change.mock.calls[0]![0] as { unset: string[]; secrets: Record<string, string> };
    expect(call.unset).toEqual(["API_KEY"]);
    expect(Object.keys(call.secrets)).not.toContain("API_KEY");
    expect(run.all()).not.toContain("db-value-not-printed");
  });

  it("R11-C-UNSET-HELP: the env unset page gives --secret the drop meaning", async () => {
    const page = await help(["env", "unset", "--help"]);
    const row = page.split("\n").find((line) => line.trimStart().startsWith("--secret "));
    expect(row).toMatch(/drop/u);
    expect(page).not.toMatch(/to keep/u);
  });

  it("R11-C-UNDO-NO-SECRET: the env set To undo (an env unset) carries no --secret flags, and keeps the environment note", async () => {
    writeRecord([revision(1, "replaced"), revision(2, "replaced"), revision(3, "live", environment({ LOG_LEVEL: "debug", FEATURE: "on" }, ["API_KEY", "DB_PASSWORD"]))]);
    const run = capture({ API_KEY: "api-value-not-printed", DB_PASSWORD: "db-value-not-printed" });
    expect(await deployCommand(["env", "set", "--local-docker", "--project", root, "--name", "sample", "FEATURE=on", "--yes"], run.io)).toBe(0);
    const undo = run.out.findIndex((line) => line.startsWith("To undo: "));
    expect(run.out[undo]).toBe(`To undo: omega deploy env unset --local-docker --project ${root} --name sample FEATURE --yes`);
    expect(run.out[undo + 1]).toBe("  (uses API_KEY, DB_PASSWORD from your environment)");
  });
});

describe("R11 C item 4: the teardown preview", () => {
  const preview = { found: true, containers: ["omega-deploy-sample-r3", "omega-deploy-sample-front"], images: ["omega-deploy-sample:r3"], untaggedImages: 1,
    untaggedImageIds: [`sha256:c51b2251c785${"0".repeat(52)}`], volumes: ["omega-deploy-sample-data"], runStoreVolume: "omega-deploy-sample-data",
    networks: ["omega-deploy-sample-net"], tokenFile: path.join(root, "token") };

  it("R11-C-TEARDOWN-KEEP: the --keep-data line names what --keep-data keeps: the stored runs, the access token and the images", async () => {
    seam.preview.mockResolvedValue(preview);
    const run = capture();
    expect(await deployCommand(["teardown", "--local-docker", "--project", root, "--name", "sample"], run.io)).toBe(2);
    expect(run.err.join("\n").split("\n")).toContain(`To keep the stored runs, the access token and the images: omega deploy teardown --local-docker --project ${root} --name sample --keep-data`);
  });

  it("R11-C-TEARDOWN-UNTAGGED: the preview names the untagged image by short id and says what it is", async () => {
    seam.preview.mockResolvedValue(preview);
    const run = capture();
    expect(await deployCommand(["teardown", "--local-docker", "--project", root, "--name", "sample"], run.io)).toBe(2);
    expect(run.err.join("\n").split("\n")).toContain("  images: omega-deploy-sample:r3 and 1 untagged image (c51b2251c785, left by a rebuilt tag)");
  });
});

describe("R11 C item 5 (S16): one not-found wording", () => {
  const missing = (verb: string) => `No local Docker deployment named sample in ${root}. Deploy it with omega deploy --local-docker, or check --project and --name.`;
  it.each(["status", "revisions"])("R11-C-NOT-FOUND: omega deploy %s names only flags it takes", async (verb) => {
    seam.status.mockResolvedValue(undefined); seam.revisions.mockResolvedValue(undefined);
    rmSync(path.join(root, ".omega"), { recursive: true, force: true });
    const run = capture();
    expect(await deployCommand([verb, "--local-docker", "--project", root, "--name", "sample"], run.io)).toBe(1);
    expect(run.err).toEqual([missing(verb)]);
    expect(run.all()).not.toContain("--revision");
  });
});
