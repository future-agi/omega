// Round 11, group A (S6, S8, S12): every exit-2 refusal of a local deploy, env set, env unset, scale or rollback prints one full
// pasteable command per choice, each on its own line, with no <...> placeholder; a release command failure prints the cause and
// the choices only; a timeout names its limit once; "Using NAME from your environment" is printed only once the command goes ahead.
// The deployers are replaced by seams that refuse as the real ones do; releaseFailureLines is called directly.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReleaseCommandFailed } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { releaseFailureLines } from "./deploy-release.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), rollback: vi.fn(), scale: vi.fn(), change: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, deployLocalDocker: local.deploy, rollbackLocalDocker: local.rollback, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.change,
    localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const API_VALUE = "r11-api-value-5521", DB_VALUE = "r11-db-value-7730";
let dir: string;

async function refuseUnlessSupplied(headline: string, base: Record<string, unknown>, supplied: Record<string, string> | undefined, revision: number): Promise<void> {
  const actual = await vi.importActual<Record<string, unknown>>("@omega/agent-server");
  const Needed = actual.LocalSecretsNeededError as new (...args: unknown[]) => Error;
  const required = ["API_KEY", "DB_PASSWORD"], missing = required.filter((key) => !Object.hasOwn(supplied ?? {}, key));
  if (missing.length > 0) throw new Needed(headline, missing, required, base, {}, revision);
}
const done = (revision: number, previousRevision: number) => ({ name: "sample", revision, previousRevision, url: "http://127.0.0.1:18761", port: 18761,
  container: `omega-deploy-sample-r${revision}`, image: `omega-deploy-sample:r${revision}`, volume: "omega-deploy-sample-runs", tokenFile: "/tmp/token", studioUrl: null, entries: [] });

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-r11-a-"));
  for (const seam of Object.values(local)) seam.mockReset();
  local.owned.mockResolvedValue(true);
  local.deploy.mockResolvedValue({ ...done(5, 4), name: "serve-fixture" });
  local.envOf.mockResolvedValue({ name: "serve-fixture", revision: 4, live: true, recorded: true, env: {}, secrets: ["API_KEY", "DB_PASSWORD"] });
  local.rollback.mockImplementation(async (options: { revision: number; secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied(`Revision ${options.revision} of sample needs its secrets again`, { verb: ["rollback", String(options.revision)], name: "sample", prefix: "omega-deploy" }, options.secrets, options.revision);
    return done(options.revision, 3);
  });
  local.scale.mockImplementation(async (options: { secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied("Scaling sample starts a new revision, which needs its secrets again", { verb: ["scale"], name: "sample", prefix: "omega-deploy", args: ["--memory", "768m"] }, options.secrets, 3);
    return { ...done(4, 3), limitChanges: [{ limit: "memory", was: "512m", serves: "768m" }], limits: { memory: "768m", cpus: null } };
  });
  local.change.mockImplementation(async (options: { set: Record<string, string>; unset: string[]; secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied("Changing the settings of sample starts a new revision, which needs its secrets again",
      { verb: ["env", "set"], name: "sample", prefix: "omega-deploy", args: Object.entries(options.set).map(([k, v]) => `${k}=${v}`) }, options.secrets, 3);
    return done(4, 3);
  });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function run(args: readonly string[], env: NodeJS.ProcessEnv = {}, isTty = false) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(args, { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env, isTty } as never);
  return { code, out, err, all: [...out, ...err].join("\n") };
}
const noPlaceholder = (text: string) => {
  expect(text).not.toMatch(/<[^>\s]*>|<[A-Za-z][^>]*>/u);
  expect(text).not.toContain("nothing to do");
};

describe("R11-A S6: the dropped-secret refusal prints both commands", () => {
  it("R11-A-DROP-TWO-COMMANDS: one full command to keep the secret and one to deploy without it, built from the user's own argv", async () => {
    const result = await run(["--local-docker", "--project", FIXTURE, "--name", "serve-fixture", "--port", "18699", "--secret", "DB_PASSWORD", "--release-command", "echo boom; exit 3"],
      { API_KEY: API_VALUE, DB_PASSWORD: DB_VALUE });
    expect(result.code).toBe(2);
    expect(local.deploy).not.toHaveBeenCalled();
    expect(result.err.join("\n").split("\n")).toEqual([
      "Revision 4 of serve-fixture has a secret this deploy does not pass: API_KEY. The new revision would run without it.",
      `To keep it: omega deploy --local-docker --project ${FIXTURE} --name serve-fixture --port 18699 --secret DB_PASSWORD --secret API_KEY --release-command 'echo boom; exit 3'`,
      `To deploy without it: omega deploy --local-docker --project ${FIXTURE} --name serve-fixture --port 18699 --secret DB_PASSWORD --release-command 'echo boom; exit 3' --yes`
    ]);
    noPlaceholder(result.all);
  });
  it("R11-A-DROP-TWO-NAMES: two dropped secrets, both added to the keep command", async () => {
    const result = await run(["--local-docker", "--project", FIXTURE, "--name", "serve-fixture"], { API_KEY: API_VALUE, DB_PASSWORD: DB_VALUE });
    expect(result.code).toBe(2);
    const lines = result.err.join("\n").split("\n");
    expect(lines).toContain(`To keep them: omega deploy --local-docker --project ${FIXTURE} --name serve-fixture --secret API_KEY --secret DB_PASSWORD`);
    expect(lines).toContain(`To deploy without them: omega deploy --local-docker --project ${FIXTURE} --name serve-fixture --yes`);
  });
});

const failed = (exitCode: number | null, extra: Record<string, unknown> = {}) => new ReleaseCommandFailed(exitCode === null
  ? "Release command timed out after 3 s (it printed nothing) for revision 7; revision 6 keeps serving." : `Release command failed (exit ${exitCode}) for revision 5; revision 4 keeps serving.`,
{ name: "ux", revision: exitCode === null ? 7 : 5, image: "omega-deploy-ux:r5", exitCode, timeoutS: exitCode === null ? 3 : 300, output: ["boom"], streamed: true,
  command: exitCode === null ? "sleep 60" : "echo boom; exit 3", recorded: "echo migrating; sleep 1", ...extra } as never);
const LOGS = "omega deploy logs --local-docker --name ux --release";

describe("R11-A S6: the release command failure block is the cause plus the choices", () => {
  it("R11-A-RELEASE-FAIL-SET: a dropped secret set in this shell: the output pointer and the retry choices", () => {
    const lines = releaseFailureLines(failed(3), { secrets: ["DB_PASSWORD"], scope: { port: 18699 }, dropped: { names: ["API_KEY"], revision: 4 }, processEnv: { API_KEY: API_VALUE } });
    expect(lines).toEqual([
      `Its output is above; ${LOGS} keeps it.`,
      "Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):",
      "  omega deploy --local-docker --name ux --port 18699 --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>'",
      "To deploy with the recorded release command (echo migrating; sleep 1) instead:",
      "  omega deploy --local-docker --name ux --port 18699 --secret API_KEY --secret DB_PASSWORD",
      "To deploy without API_KEY again instead, put the corrected command in place of <corrected command> in this line:",
      "  omega deploy --local-docker --name ux --port 18699 --secret DB_PASSWORD --release-command '<corrected command>' --yes"
    ]);
  });
  it("R11-A-RELEASE-FAIL-UNSET: a dropped secret not set in this shell is named for export without a secret-value placeholder", () => {
    const lines = releaseFailureLines(failed(3), { secrets: ["DB_PASSWORD"], scope: { port: 18699 }, dropped: { names: ["API_KEY"], revision: 4 }, processEnv: {} });
    expect(lines[1]).toBe("Fix the command, then deploy again. To keep API_KEY (left out of this deploy), export it in this shell first.");
    noPlaceholder(lines.join("\n").replaceAll("<corrected command>", ""));
    expect(lines.join("\n")).not.toContain("export API_KEY=");
  });
  it("R11-A-RELEASE-FAIL-TRIMMED: no image-kept sentence or 'nothing to do' aside", () => {
    const text = releaseFailureLines(failed(3), { dropped: { names: ["API_KEY"], revision: 4 }, processEnv: { API_KEY: API_VALUE } }).join("\n");
    expect(text).not.toContain("is kept for now");
    expect(text).not.toContain("still runs the recorded one");
    expect(text).not.toContain("remove --secret");
    noPlaceholder(text.replaceAll("<corrected command>", ""));
  });
});

describe("R11-A S8: the release timeout block names its limit once", () => {
  it("R11-A-TIMEOUT-ONCE: '3 s' appears once (the failure line); the warning is one line; the logs line and the retry stay", () => {
    const error = failed(null, { output: [], streamed: undefined, seconds: 3.2, recorded: "echo fixed" });
    const lines = releaseFailureLines(error, { secrets: ["API_KEY", "DB_PASSWORD"], scope: { port: 18699, releaseTimeout: 3 } });
    const text = [error.message, ...lines].join("\n");
    expect(text.match(/\b3 s\b/gu)?.length).toBe(1);
    expect(lines).toEqual([
      "Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.",
      `See what it did before it was stopped: ${LOGS}`,
      "Retry with a longer limit: omega deploy --local-docker --name ux --port 18699 --secret API_KEY --secret DB_PASSWORD --release-command 'sleep 60' --release-timeout 300"
    ]);
  });
});

describe("R11-A S12: the environment lead-in and the secrets refusal", () => {
  const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];
  it("R11-A-ROLLBACK-NO-LEADIN: a rollback refused for a missing secret prints no 'Using ... from your environment' line", async () => {
    const result = await run(["rollback", "1", ...FLAGS(), "--yes"], { DB_PASSWORD: DB_VALUE });
    expect(result.code).toBe(2);
    expect(result.all).not.toMatch(/Using .* from your environment/u);
    const lines = result.err.join("\n").split("\n");
    const at = lines.indexOf("Export API_KEY in this shell first, then run:");
    expect(at).toBeGreaterThan(-1);
    expect(lines[at + 1]).toBe(`  omega deploy rollback 1 --local-docker --project ${dir} --name sample --secret API_KEY --secret DB_PASSWORD --yes`);
    noPlaceholder(result.all);
    expect(result.all).not.toContain(DB_VALUE);
  });
  it("R11-A-SCALE-ENV-NO-LEADIN: scale and env set refused for a missing secret print no lead-in either", async () => {
    for (const args of [["scale", ...FLAGS(), "--memory", "768m", "--yes"], ["env", "set", "A=1", ...FLAGS(), "--yes"]]) {
      const result = await run(args, { DB_PASSWORD: DB_VALUE });
      expect(result.code).not.toBe(0);
      expect(result.all).not.toMatch(/Using .* from your environment/u);
      expect(result.err.join("\n")).toContain("Export API_KEY in this shell first, then run:");
      noPlaceholder(result.all);
    }
  });
  it("R11-A-LEADIN-WHEN-GOING-AHEAD: with every secret set the lead-in prints, without the word 'never'", async () => {
    const result = await run(["rollback", "1", ...FLAGS(), "--yes"], { API_KEY: API_VALUE, DB_PASSWORD: DB_VALUE });
    expect(result.code).toBe(0);
    expect(result.out).toContain("Using API_KEY, DB_PASSWORD from your environment.");
  });
});

describe("R11-A S6: other exit-2 refusals print the full command", () => {
  it("R11-A-NO-EFFECT-FLAG: a flag with no effect prints the same command without it", async () => {
    const result = await run(["env", "set", "--local-docker", "--name", "ux", "LOG_LEVEL=info", "--port", "18699", "--yes"]);
    expect(result.code).toBe(2);
    const lines = result.err.join("\n").split("\n");
    expect(lines).toEqual([
      "--port has no effect for omega deploy env set; nothing was changed. env set keeps the deployment's port; --port applies to omega deploy --local-docker. Run it without --port:",
      "  omega deploy env set --local-docker --name ux LOG_LEVEL=info --yes"
    ]);
    noPlaceholder(result.all);
  });
  it("R11-A-NO-EFFECT-FLAG-EQUALS: a --flag=value form is removed whole", async () => {
    const result = await run(["scale", "--local-docker", "--name", "ux", "--memory", "768m", "--port=18699", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n").split("\n")).toContain("  omega deploy scale --local-docker --name ux --memory 768m --yes");
  });
  it("R11-A-SCALE-CONFIRM: a local scale without --yes prints the command to confirm", async () => {
    const result = await run(["scale", ...FLAGS(), "--memory", "768m"]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n").split("\n")).toContain(`To confirm: omega deploy scale ${FLAGS().join(" ")} --memory 768m --yes`);
    noPlaceholder(result.all);
  });
  it("R11-A-ROLLBACK-CONFIRM: a local rollback without --yes prints the command to confirm", async () => {
    const result = await run(["rollback", "1", ...FLAGS()]);
    expect(result.err.join("\n").split("\n")).toContain(`To confirm: omega deploy rollback 1 ${FLAGS().join(" ")} --yes`);
    noPlaceholder(result.all);
  });
  const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];
});
