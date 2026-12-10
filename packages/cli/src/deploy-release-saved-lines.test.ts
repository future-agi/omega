// A local deployment saves its release command and runs it on each later deploy: the deploy says so once when it saves one, names a
// saved one each time it runs it (with the flag that clears it), and says when --no-release-command cleared it.
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ deploy: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, deployLocalDocker: local.deploy };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
const TOKEN = "Tk3_-" + "c".repeat(38);
const SAVED = { command: "node scripts/migrate.mjs", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" };
const CLEAR = "Clear it with --no-release-command.";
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
/** The deployer's result for a revision 3 that replaced revision 2; `ran` adds the release run it reports. */
function deployed(ran: boolean, previousRevision: number | null = 2) {
  return { name: NAME, revision: 3, previousRevision, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3",
    image: "omega-deploy-sample:r3", volume: "v", tokenFile: path.join(directory, "token"), studioUrl: null, entries: [],
    ...(previousRevision === null ? { bundle: { files: 4, sha256: "b".repeat(64), excluded: [] } } : {}),
    ...(ran ? { release: { seconds: 0.3, exitCode: 0 } } : {}) };
}
const deploy = (...flags: string[]) => ["--local-docker", "--project", root, "--name", NAME, "--no-studio", ...flags];
const lines = (out: readonly string[], pattern: RegExp) => out.filter((line) => pattern.test(line));

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-release-saved-lines-")));
  cpSync(FIXTURE, root, { recursive: true });
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "token"), `${TOKEN}\n`, { mode: 0o600 });
  local.deploy.mockReset();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("omega deploy --local-docker --release-command saves the command and says so", () => {
  it("a first --release-command prints one line: saved, runs on every later deploy, and the flag that clears it", async () => {
    local.deploy.mockResolvedValue(deployed(true, null));
    const run = capture();
    expect(await deployCommand(deploy("--release-command", "node scripts/migrate.mjs"), run.io)).toBe(0);
    expect(lines(run.out, /--no-release-command/u)).toEqual(["Saved release command 'node scripts/migrate.mjs'; it runs on every later deploy. Clear it with --no-release-command."]);
  });

  it("a --release-command that replaces a saved one prints the saved line for the new command", async () => {
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record({ release: SAVED })));
    local.deploy.mockResolvedValue(deployed(true));
    const run = capture();
    expect(await deployCommand(deploy("--release-command", "npm run migrate"), run.io)).toBe(0);
    expect(lines(run.out, /--no-release-command/u)).toEqual(["Saved release command 'npm run migrate'; it runs on every later deploy. Clear it with --no-release-command."]);
  });
});

describe("omega deploy --local-docker that runs a saved release command", () => {
  it("a plain redeploy prints one line naming the saved command it ran, with the flag that clears it", async () => {
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record({ release: SAVED })));
    local.deploy.mockResolvedValue(deployed(true));
    const run = capture();
    expect(await deployCommand(deploy(), run.io)).toBe(0);
    expect(lines(run.out, /--no-release-command/u)).toEqual([`This deploy ran the saved release command 'node scripts/migrate.mjs'. ${CLEAR}`]);
  });
});

describe("omega deploy --local-docker --no-release-command", () => {
  it("prints one line that it cleared the saved command", async () => {
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record({ release: SAVED })));
    local.deploy.mockImplementation(async (options: { log?: (line: string) => void }) => {
      options.log?.("Cleared the recorded release command (was: node scripts/migrate.mjs); none ran.");
      return deployed(false);
    });
    const run = capture();
    expect(await deployCommand(deploy("--no-release-command"), run.io)).toBe(0);
    expect(lines(run.out, /[Cc]leared/u)).toEqual(["Cleared the saved release command 'node scripts/migrate.mjs'; later deploys run none."]);
  });
});
