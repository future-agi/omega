// Round 6, settings set with `omega deploy env set --local-docker` carry forward (agent-server local-docker-r6-settings.test.ts holds the
// deployer's side). The CLI: --reset-settings reaches the deployer as resetSettings on a plain --local-docker deploy and is a usage error
// (exit 2) anywhere else; `omega deploy --help` names it; --json carries the deployer's carriedSettings / resetSettings as they were; and
// `omega deploy status --local-docker` says, on its one Settings row, which settings came from env set and that the next deploy keeps
// them (names only), keeping today's text when none did. The deployer and status are mocks, as in deploy-release-r5-lines.test.ts.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

const local = vi.hoisted(() => ({ status: vi.fn(), owned: vi.fn(), deploy: vi.fn(), scale: vi.fn(), env: vi.fn(), rollback: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, localDockerStatus: local.status, localDeploymentOwnedHere: local.owned, deployLocalDocker: local.deploy, scaleLocalDocker: local.scale,
    changeLocalDockerEnv: local.env, rollbackLocalDocker: local.rollback };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
const URL_ = "http://127.0.0.1:43123";
let root: string;
/** Round 9: the Settings row ends with the read that prints the values (the row itself holds names only). */
const values = () => `values: omega deploy env list --local-docker --project ${root} --name ${NAME}`;
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const deployed = (extra: Record<string, unknown> = {}) => ({ name: NAME, revision: 5, previousRevision: 4, url: URL_, port: 43123, container: "omega-deploy-sample-r5",
  image: "omega-deploy-sample:r5", volume: "v", tokenFile: "/tmp/token", studioUrl: null, entries: [], ...extra });
function statusOf(revision: Record<string, unknown>) {
  return { record: { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 4,
    revisions: [{ revision: 4, status: "live", image: "i4", container: "omega-deploy-sample-r4", createdAt: "2026-11-01T00:00:00Z",
      bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), ...revision }] },
    container: "omega-deploy-sample-r4", state: "running", url: URL_, health: { status: 200, body: { status: "ok" } }, runtime: null };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r6-settings-cli-")));
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("--reset-settings on a plain local deploy", () => {
  it("reaches the deployer as resetSettings: true, and is absent without the flag", async () => {
    local.deploy.mockResolvedValue(deployed());
    const out = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--reset-settings"], out.io), out.err.join("\n")).toBe(0);
    expect(local.deploy.mock.calls[0]![0]).toMatchObject({ resetSettings: true });
    const plain = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME], plain.io), plain.err.join("\n")).toBe(0);
    expect(Object.hasOwn(local.deploy.mock.calls[1]![0], "resetSettings")).toBe(false);
  });

  it("prints the deployer's Keeping line as progress, and --json carries carriedSettings and resetSettings as the deployer returned them", async () => {
    const keeping = "Keeping FEATURE, LOG_LEVEL from revision 4 (set with omega deploy env set); --reset-settings drops them.";
    local.deploy.mockImplementation(async (options: { log?: (line: string) => void }) => {
      options.log?.(keeping);
      return deployed({ carriedSettings: { names: ["FEATURE", "LOG_LEVEL"], fromRevision: 4 } });
    });
    const out = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME], out.io), out.err.join("\n")).toBe(0);
    expect(out.out).toContain(`  ${keeping}`);
    const json = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--json"], json.io), json.err.join("\n")).toBe(0);
    expect(JSON.parse(json.out.join("\n")).carriedSettings).toEqual({ names: ["FEATURE", "LOG_LEVEL"], fromRevision: 4 });
    local.deploy.mockResolvedValue(deployed({ resetSettings: { names: ["FEATURE"], fromRevision: 4 } }));
    const reset = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--reset-settings", "--json"], reset.io), reset.err.join("\n")).toBe(0);
    expect(JSON.parse(reset.out.join("\n")).resetSettings).toEqual({ names: ["FEATURE"], fromRevision: 4 });
  });

  it("is refused outside a plain --local-docker deploy with a usage error (exit 2), before any deployer runs", async () => {
    for (const args of [
      ["status", "--local-docker", "--project", root, "--name", NAME, "--reset-settings"],
      ["rollback", "3", "--local-docker", "--project", root, "--name", NAME, "--yes", "--reset-settings"],
      ["scale", "--local-docker", "--project", root, "--name", NAME, "--memory", "512m", "--reset-settings"],
      ["env", "set", "A=1", "--local-docker", "--project", root, "--name", NAME, "--yes", "--reset-settings"],
      ["--control-plane", "http://127.0.0.1:9", "--token-file", path.join(root, "t"), "--project", FIXTURE, "--name", NAME, "--reset-settings"],
      ["--local-docker", "--image-uri", `example/image@sha256:${"a".repeat(64)}`, "--project", root, "--name", NAME, "--reset-settings"]
    ]) {
      const out = capture();
      expect(await deployCommand(args, out.io), args.join(" ")).toBe(2);
      expect(out.err.join("\n")).toMatch(/--reset-settings is for omega deploy --local-docker/u);
    }
    for (const mock of [local.deploy, local.scale, local.env, local.rollback, local.status]) expect(mock).not.toHaveBeenCalled();
  });

  it("is named in omega deploy --help", () => {
    const help = deployHelp();
    expect(help).toMatch(/--reset-settings +--local-docker: .*env set/u);
  });
});

describe("status: the Settings row says which settings came from env set", () => {
  const args = () => ["status", "--local-docker", "--project", root, "--name", NAME];
  const settingsRow = async (revision: Record<string, unknown>) => {
    local.status.mockResolvedValue(statusOf(revision));
    const out = capture();
    await deployCommand(args(), out.io);
    return out.out.filter((line) => line.startsWith("  Settings"));
  };

  it("all settings set with env set: their names, and that the next deploy keeps them (one line, names only)", async () => {
    const rows = await settingsRow({ environment: { env: { FEATURE: "on", LOG_LEVEL: "debug" }, secrets: [] }, envSetSettings: ["FEATURE", "LOG_LEVEL"] });
    expect(rows).toEqual([`  Settings   FEATURE, LOG_LEVEL (set with env set; the next deploy keeps them, --reset-settings drops them; ${values()})`]);
  });

  it("some from the project, some from env set: names which came from env set", async () => {
    const rows = await settingsRow({ environment: { env: { A: "1", FEATURE: "on" }, secrets: [] }, envSetSettings: ["FEATURE"] });
    expect(rows).toEqual([`  Settings   A, FEATURE (FEATURE set with env set; the next deploy keeps it, --reset-settings drops it; ${values()})`]);
  });

  it("none from env set (or a record before this field, or a malformed field): today's text", async () => {
    expect(await settingsRow({ environment: { env: { A: "1", FEATURE: "on" }, secrets: [] } })).toEqual([`  Settings   A, FEATURE (${values()})`]);
    expect(await settingsRow({ environment: { env: { A: "1" }, secrets: [] }, envSetSettings: [] })).toEqual([`  Settings   A (${values()})`]);
    expect(await settingsRow({ environment: { env: { A: "1" }, secrets: [] }, envSetSettings: "A" })).toEqual([`  Settings   A (${values()})`]);
    // A name the environment does not hold, or one that is no NAME, is never shown.
    expect(await settingsRow({ environment: { env: { A: "1" }, secrets: [] }, envSetSettings: ["GONE", "bad\u001b[2J"] })).toEqual([`  Settings   A (${values()})`]);
  });
});
