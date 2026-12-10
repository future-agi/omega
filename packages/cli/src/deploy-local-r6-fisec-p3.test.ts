// fi-security round 6, integrator 3 (p3), the CLI's side. (BK2R6-4/BK2R6-2) A recorded release command (which a planted record may carry)
// is shown through agent-server's escapeReleaseCommandForDisplay on every CLI line that names it: status's Command row under "Release
// command" and under a "Last deploy" failure, the failure's "recorded release command is unchanged" line, and the env set/unset
// confirmation's "This re-runs the release command:"; C0, DEL and C1 (ESC, CSI U+009B, NEL U+0085) show as \uXXXX, masked before the cut,
// and a command holding any of them is never printed as a runnable --release-command. Revision numbers a status line names are safe
// integers. (BK2R6-3) The refusal of a damaged envSetSettings list suggests a --reset-settings deploy that carries --project, --prefix and
// --no-project-env as the retry lines do. (BK2CS-2) is the deployer's line; the CLI prints it as progress.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { releaseFailureLines, releaseStatusLines } from "./deploy-release.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), env: vi.fn(), envOf: vi.fn(), owned: vi.fn(), scale: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // The env proof seams (deploy-env.ts asks them before the deployer, which is a seam here): proven.
  return { ...actual, refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true, deployLocalDocker: local.deploy, changeLocalDockerEnv: local.env, localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned, scaleLocalDocker: local.scale };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
const VALUE = "sentinel-planted-0001";
const COMMAND = "node m.js \u001b[31m \u009b2J \u0085 done";
const SHOWN = "node m.js \\u001b[31m \\u009b2J \\u0085 done";
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
let root: string, directory: string;

function writeRecord(release: Record<string, unknown> | undefined) {
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 2,
    ...(release === undefined ? {} : { release }),
    revisions: [1, 2].map((n) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z", status: n === 2 ? "live" : "replaced",
      bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), environment: { env: {}, secrets: [] } })) }));
}
function capture(env: NodeJS.ProcessEnv = {}, terminal: { isTty?: boolean } = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => `${out.join("\n")}\n${err.join("\n")}`,
    io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env, ...terminal } as never };
}
const failureOf = async (command: string, extra: Record<string, unknown>, exitCode: number | null) => {
  const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return new ReleaseCommandFailed(`Release command ${exitCode === null ? "timed out" : "failed"} for revision 3; revision 2 keeps serving.`,
    { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode, timeoutS: 5, output: [], command, ...extra } as never);
};
const revision = (n: unknown, extra: Record<string, unknown> = {}) => ({ revision: n, status: "replaced", createdAt: `2026-11-0${typeof n === "number" ? n : 5}T00:00:00Z`, ...extra });
const release = { command: COMMAND, timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" };

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r6-fisec-p3-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true);
  local.envOf.mockResolvedValue({ name: NAME, revision: 2, live: true, recorded: true, env: {}, secrets: [] });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("BK2R6-4/BK2R6-2: the CLI shows a recorded release command escaped", () => {
  it("status: the Command row under Release command shows ESC, C1 CSI and NEL escaped", () => {
    const lines = releaseStatusLines({ revisions: [revision(1), revision(2, { status: "live" })], release } as never, NAME);
    expect(lines).toContain(`    Command   ${SHOWN}`);
    expect(lines.filter((line) => CONTROL.test(line))).toEqual([]);
  });

  it("status: under a Last deploy release failure the Command row is escaped, and the mask comes before the cut", () => {
    const lines = releaseStatusLines({ revisions: [revision(1, { status: "live" }), revision(2, { status: "failed", failure: "release command exit 3" })],
      release: { ...release, command: `\u001b${"x".repeat(50)} ${VALUE} tail` } } as never, NAME, undefined, undefined, (text) => text.replaceAll(VALUE, "[redacted]"));
    expect(lines[0]).toMatch(/^Last deploy: r2 failed in the release command \(exit 3\)/u);
    expect(lines).toContain(`    Command   \\u001b${"x".repeat(50)} [re…`);
    expect(lines.join("\n")).not.toContain(VALUE.slice(0, 3));
  });

  it("status: a revision whose number is not a safe integer is never named (no rNaN, no r1e+300)", () => {
    const lines = releaseStatusLines({ revisions: [revision(1, { status: "live" }), revision("2\u001b[31m", { status: "failed", failure: "release command exit 3" }),
      revision(1e300, { status: "failed", failure: "release command exit 4" })], release } as never, NAME);
    expect(lines.join("\n")).not.toMatch(/rNaN|r1e\+300|\u001b/u);
    expect(lines.some((line) => line.startsWith("Last deploy:") || line.includes("Earlier:"))).toBe(false);
  });

  it("the failure's 'next deploy still runs the recorded release command' line is escaped, and a command holding a C1 character is never offered to run", async () => {
    const lines = releaseFailureLines(await failureOf("node m.js \u009b2J", { recorded: COMMAND }, null), {});
    expect(lines.join("\n")).not.toContain("still runs the recorded one"); // round 11 (S6): the failure block does not repeat the recorded command
    expect(lines.filter((line) => CONTROL.test(line))).toEqual([]);
    expect(lines.find((line) => line.includes("omega deploy --local-docker"))).toContain("--release-command '<the same command>' --release-timeout 300");
  });

  it("the env set and env unset confirmation's 'This re-runs the release command:' is escaped", async () => {
    writeRecord(release);
    for (const args of [["set", "A=2"], ["unset", "A"]]) {
      const run = capture({}, { isTty: false });
      expect(await deployCommand(["env", ...args, "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(2);
      expect(run.err.join("\n")).toContain(`This re-runs the release command: ${SHOWN}.\nTo confirm: `);
      expect(CONTROL.test(run.err.join("\n").replaceAll("\n", ""))).toBe(false);
    }
  });
});

/**
 * The deployer's refusal of a damaged envSetSettings list on revision 4, as a deploy, env set or scale throws it: the exported class when
 * the package has it (agent-server's own test proves revisionEnvSetSettings throws that), else what the source decoder throws.
 */
async function damagedListRefusal(): Promise<Error> {
  const actual = await vi.importActual<Record<string, unknown>>("@omega/agent-server");
  const Refusal = actual.LocalEnvSetSettingsMalformed as (new (deployment: string, revision: number) => Error) | undefined;
  if (Refusal !== undefined) return new Refusal(NAME, 4);
  const { revisionEnvSetSettings } = await vi.importActual<{ revisionEnvSetSettings: (revision: unknown, deployment: string) => string[] }>("../../agent-server/src/deploy/local-record.js");
  try { revisionEnvSetSettings({ revision: 4, environment: { env: { FEATURE: "on" }, secrets: [] }, envSetSettings: ["FEATURE", "not a name"] }, NAME); } catch (error) { return error as Error; }
  throw new Error("the damaged list was accepted");
}
const suggestion = (err: readonly string[]) => err.join("\n").match(/deploy with (omega deploy [^\n]*?--reset-settings)/u)?.[1];

describe("BK2R6-3: the --reset-settings suggestion for a damaged env-set list carries the invocation's scope", () => {
  it("a deploy with --project, --prefix and --no-project-env: the suggested command carries all three", async () => {
    local.deploy.mockRejectedValue(await damagedListRefusal());
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--prefix", "acme-deploy", "--no-project-env"], run.io)).toBe(1);
    expect(suggestion(run.err), run.err.join("\n")).toBe(`omega deploy --local-docker --project ${FIXTURE} --name ${NAME} --prefix acme-deploy --no-project-env --reset-settings`);
  });

  it("a deploy from the project directory with the default prefix: neither --project nor --prefix", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(FIXTURE);
    local.deploy.mockRejectedValue(await damagedListRefusal());
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME], run.io)).toBe(1);
    expect(suggestion(run.err), run.err.join("\n")).toBe(`omega deploy --local-docker --name ${NAME} --reset-settings`);
  });

  it("an env set and a scale refused for the damaged list suggest the deploy with --project and --prefix (they take no --no-project-env)", async () => {
    writeRecord(undefined);
    local.env.mockRejectedValue(await damagedListRefusal());
    const env = capture({}, { isTty: false });
    expect(await deployCommand(["env", "set", "A=2", "--local-docker", "--project", root, "--name", NAME, "--prefix", "acme-deploy", "--yes"], env.io)).toBe(1);
    expect(suggestion(env.err), env.err.join("\n")).toBe(`omega deploy --local-docker --project ${root} --name ${NAME} --prefix acme-deploy --reset-settings`);
    local.scale.mockRejectedValue(await damagedListRefusal());
    const scale = capture({}, { isTty: false });
    expect(await deployCommand(["scale", "--local-docker", "--project", root, "--name", NAME, "--prefix", "acme-deploy", "--memory", "512m", "--yes"], scale.io), scale.err.join("\n")).toBe(1);
    expect(suggestion(scale.err), scale.err.join("\n")).toBe(`omega deploy --local-docker --project ${root} --name ${NAME} --prefix acme-deploy --reset-settings`);
  });
});
