// Round 10, group A (RED first).
// S4: a successful local env set / env unset prints one result line that names what changed (names only, never a value) and says when
// the release command was skipped, then a To undo line that is the change's direct inverse where one can be printed (env unset of an
// added name; env set NAME=<previous value> of a changed or removed one when that value may be printed; scale --memory/--cpus back to the
// previous limit), else the rollback form. S6: a failed release whose left-out secrets are all set in this shell drops the "set it in
// your environment first" lead-in. Consistency: the "Roll back to rN:" line after a refused rollback carries the target's --secret flags
// and notes, as every To undo rollback line does. The deployer is a synthetic seam; nothing here talks to Docker.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReleaseCommandFailed } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { releaseFailureLines } from "./deploy-release.js";

const seam = vi.hoisted(() => ({ change: vi.fn(), scale: vi.fn(), rollback: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true,
  changeLocalDockerEnv: seam.change, scaleLocalDocker: seam.scale, rollbackLocalDocker: seam.rollback, revisionNamesProvenHere: seam.proven
}));

const SECRET = "s3cr3t-value-never-printed";
let root = "";
const environment = (env: Record<string, string>, secrets: string[] = []) => ({ environment: { env, secrets } });
const revision = (n: number, status: string, extra: object = {}) => ({ revision: n, image: `omega-deploy-sample:r${n}`, container: `omega-deploy-sample-r${n}`,
  bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: "2026-11-01T00:00:00Z", status, ...environment({ LOG_LEVEL: "debug", FEATURE: "on" }), ...extra });
function writeRecord(revisions: object[], extra: object = {}) {
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123,
    volume: "omega-deploy-sample-data", studio: false, current: 3, revisions, ...extra }));
}
const history = (second: object = {}, third: object = {}) => [revision(1, "replaced"), revision(2, "replaced", second), revision(3, "live", third)];
const changed = { name: "sample", revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3", image: "omega-deploy-sample:r3" };
const RELEASE = { release: { command: "node migrate.js", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" } };

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r10-undo-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
  seam.change.mockResolvedValue(changed);
  writeRecord(history());
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
const scope = () => ["--local-docker", "--project", root, "--name", "sample"];
const pasted = (verb: string, args: string) => `omega deploy ${verb} --local-docker --project ${root} --name sample ${args}`;
const after = (lines: string[], first: string) => lines.slice(lines.indexOf(first));

describe("S4: one result line naming what changed, then the direct inverse as the undo", () => {
  it("R10-S4-SKIP: env set --skip-release-command: the result line names the changed setting and the skipped release command; undo sets the previous value back, skipping it again", async () => {
    writeRecord(history(), RELEASE);
    const run = capture();
    expect(await deployCommand(["env", "set", ...scope(), "LOG_LEVEL=info", "--skip-release-command", "--yes"], run.io)).toBe(0);
    const line = "Revision 3 of sample is live; LOG_LEVEL changed; release command skipped.";
    expect(run.out).toContain(line);
    expect(after(run.out, line)).toEqual([line, `To undo: ${pasted("env set", "LOG_LEVEL=debug --skip-release-command --yes")}`]);
    expect(run.all()).not.toContain("Changed the settings of");
  });

  it("R10-S4-ADDED: a newly added setting is undone with env unset", async () => {
    const run = capture();
    expect(await deployCommand(["env", "set", ...scope(), "NEW_FLAG=1", "--yes"], run.io)).toBe(0);
    const line = "Revision 3 of sample is live; NEW_FLAG added.";
    expect(after(run.out, line)).toEqual([line, `To undo: ${pasted("env unset", "NEW_FLAG --yes")}`]);
  });

  it("R10-S4-UNSET: an unset setting is undone with env set of its previous value", async () => {
    const run = capture();
    expect(await deployCommand(["env", "unset", ...scope(), "FEATURE", "--yes"], run.io)).toBe(0);
    const line = "Revision 3 of sample is live; FEATURE removed.";
    expect(after(run.out, line)).toEqual([line, `To undo: ${pasted("env set", "FEATURE=on --yes")}`]);
  });

  it("R10-S4-MIXED: a change that both added and changed names needs two inverses: the rollback form instead", async () => {
    const run = capture();
    expect(await deployCommand(["env", "set", ...scope(), "NEW_FLAG=1", "LOG_LEVEL=info", "--yes"], run.io)).toBe(0);
    const line = "Revision 3 of sample is live; NEW_FLAG added; LOG_LEVEL changed.";
    expect(after(run.out, line)).toEqual([line, `To undo: ${pasted("rollback 2", "--yes")}`]);
  });

  it("R10-S4-SECRET-VALUE: a previous value that is a secret's value never prints: the rollback form instead", async () => {
    writeRecord(history(environment({ LOG_LEVEL: SECRET, FEATURE: "on" })));
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["env", "set", ...scope(), "LOG_LEVEL=info", "--secret", "API_KEY", "--yes"], run.io)).toBe(0);
    expect(run.out).toContain(`To undo: ${pasted("rollback 2", "--yes")}`);
    expect(run.all()).not.toContain(SECRET);
  });

  it("R10-S4-SECRET-FLAGS: the inverse carries the live revision's recorded secrets as --secret NAME, with the environment note", async () => {
    writeRecord(history(environment({ FEATURE: "on" }, ["API_KEY"]), environment({ FEATURE: "off" }, ["API_KEY"])));
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["env", "set", ...scope(), "FEATURE=off", "--yes"], run.io)).toBe(0);
    const undo = run.out.findIndex((line) => line.startsWith("To undo: "));
    expect(run.out[undo]).toBe(`To undo: ${pasted("env set", "FEATURE=on --secret API_KEY --yes")}`);
    expect(run.out[undo + 1]).toBe("  (uses API_KEY from your environment)");
    expect(run.all()).not.toContain(SECRET);
  });

  it("R10-S4-SCALE: a scale is undone with scale back to the previous limit; from no limit, the rollback form", async () => {
    // Round 11 (group E): from no limit the inverse is a scale too, `--memory none`; the test name is kept.
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "1g", cpus: null }, limitChanges: [{ limit: "memory", serves: "1g", was: "512m", wasRevision: 2 }] });
    const run = capture();
    expect(await deployCommand(["scale", ...scope(), "--memory", "1g", "--yes"], run.io)).toBe(0);
    expect(run.out).toContain(`To undo: ${pasted("scale", "--memory 512m --yes")}`);
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "1g", cpus: null }, limitChanges: [{ limit: "memory", serves: "1g", was: null, wasRevision: 2 }] });
    const none = capture();
    expect(await deployCommand(["scale", ...scope(), "--memory", "1g", "--yes"], none.io)).toBe(0);
    expect(none.out).toContain(`To undo: ${pasted("scale", "--memory none --yes")}`);
  });

  it("R10-S4-JSON: no undo line with --json", async () => {
    const run = capture();
    expect(await deployCommand(["env", "set", ...scope(), "LOG_LEVEL=info", "--yes", "--json"], run.io)).toBe(0);
    expect(run.all()).not.toContain("To undo");
  });
});

describe("S6: a left-out secret already set in this shell needs no export lead-in", () => {
  const failed = () => new ReleaseCommandFailed("Release command failed for revision 5; revision 4 keeps serving.",
    { name: "ux", revision: 5, image: "omega-deploy-ux:r5", exitCode: 3, timeoutS: 300, output: [], command: "echo boom; exit 3", recorded: null } as never);

  it("R10-S6-SET: all set: \"Fix the command, then deploy again.\", the placeholder instruction, then the retry", () => {
    // Round 11 (S6): no status note for a name already set (the aside is gone); the edit line follows "Fix the command, then deploy again."
    const lines = releaseFailureLines(failed(), { dropped: { names: ["API_KEY"], revision: 4 }, processEnv: { API_KEY: "set" } });
    const fix = lines.indexOf("Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):");
    expect(fix).toBeGreaterThan(-1);
    expect(lines[fix + 1]).toBe("  omega deploy --local-docker --name ux --secret API_KEY --release-command '<corrected command>'");
    expect(lines.join("\n")).not.toContain("nothing to do");
    expect(lines.join("\n")).not.toContain("in this shell first");
  });

  it("R10-S6-UNSET: not set: the export lead-in stays as it is", () => {
    const lines = releaseFailureLines(failed(), { dropped: { names: ["API_KEY"], revision: 4 }, processEnv: {} });
    expect(lines).toContain("Fix the command, then deploy again. To keep API_KEY (left out of this deploy), export it in this shell first.");
    expect(lines.join("\n")).not.toContain("<value>");
  });

  it("R10-S6-MIXED: one set, one not: the lead-in names only the one to export", () => {
    const lines = releaseFailureLines(failed(), { dropped: { names: ["API_KEY", "DB_PASSWORD"], revision: 4 }, processEnv: { API_KEY: "set" } });
    expect(lines).toContain("Fix the command, then deploy again. To keep DB_PASSWORD (left out of this deploy), export it in this shell first.");
    expect(lines.join("\n")).not.toContain("nothing to do");
    expect(lines.join("\n")).not.toContain("<value>");
  });
});

describe("every printed rollback command carries the target's --secret flags", () => {
  async function refuse() {
    const { LocalDeployError } = await import("@omega/agent-server");
    seam.rollback.mockRejectedValueOnce(new LocalDeployError("Revision 1 of sample never served (it is failed)."));
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["rollback", "1", ...scope(), "--yes"], run.io)).toBe(2);
    return run;
  }
  beforeEach(() => { writeRecord([revision(1, "failed"), revision(2, "replaced", environment({ FEATURE: "on" }, ["API_KEY"])), revision(3, "live", environment({ FEATURE: "off" }, ["API_KEY"]))]); });

  it("R10-ROLLBACK-NEXT: the Roll back to rN line names the target's recorded secret, with the environment note below it", async () => {
    const run = await refuse();
    const at = run.err.findIndex((line) => line.startsWith("Roll back to r2: "));
    expect(run.err[at]).toBe(`Roll back to r2: ${pasted("rollback 2", "--secret API_KEY --yes")}`);
    expect(run.err[at + 1]).toBe("  (uses API_KEY from your environment)");
    expect(run.all()).not.toContain(SECRET);
  });

  it("R10-ROLLBACK-NEXT-WITHHELD: a target not proven this machine's: no name, and the withheld note", async () => {
    seam.proven.mockResolvedValue(false);
    const run = await refuse();
    expect(run.err).toContain(`Roll back to r2: ${pasted("rollback 2", "--yes")}`);
    expect(run.err.join("\n")).toContain("Recorded secret names are left out of the commands above");
    expect(run.all()).not.toContain("API_KEY");
  });
});
