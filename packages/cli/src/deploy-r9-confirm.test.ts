// Round 9: a local confirmation prints the command to paste (the user's own, with --yes), an env change that would re-run a recorded
// release command points at --skip-release-command, status points at where a setting's value is read, and a successful env set, env
// unset or scale prints how to undo it. The deployer is a synthetic seam; nothing here talks to Docker.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const seam = vi.hoisted(() => ({ change: vi.fn(), scale: vi.fn(), status: vi.fn(), teardown: vi.fn(), preview: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true,
  changeLocalDockerEnv: seam.change, scaleLocalDocker: seam.scale, localDockerStatus: seam.status,
  teardownLocalDocker: seam.teardown, previewTeardownLocalDocker: seam.preview, revisionNamesProvenHere: seam.proven
}));

const SECRET = "s3cr3t-value-never-printed";
let root = "";
const revision = (n: number, extra: object = {}) => ({ revision: n, image: `omega-deploy-sample:r${n}`, container: `omega-deploy-sample-r${n}`, bundleSha256: "b".repeat(64),
  contentSha256: "c".repeat(64), createdAt: "2026-11-01T00:00:00Z", status: n === 2 ? "live" : "replaced",
  environment: { env: { LOG_LEVEL: "debug", FEATURE: "on" }, secrets: [] }, ...extra });
function record(extra: object = {}, first: object = {}) {
  return { schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123, volume: "omega-deploy-sample-data", studio: false, current: 2,
    revisions: [revision(1, first), revision(2)], ...extra };
}
function writeRecord(value: object = record()) {
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(value));
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r9-confirm-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
  writeRecord();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
const scope = () => ["--local-docker", "--project", root, "--name", "sample"];
const pasted = (verb: string, args: string) => `omega deploy ${verb} --local-docker --project ${root} --name sample ${args}`;

describe("a local confirmation prints the command to paste", () => {
  it("R9-CONFIRM-ENV-SET: env set without --yes prints the same command with --yes, settings as given, secrets by name only", async () => {
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["env", "set", ...scope(), "FEATURE=on", "GREETING=hello world", "--secret", "API_KEY"], run.io)).toBe(2);
    const text = run.err.join("\n");
    expect(text).toContain(`To confirm: ${pasted("env set", "FEATURE=on 'GREETING=hello world' --secret API_KEY --yes")}`);
    expect(text).not.toContain("Repeat with --yes");
    expect(run.all()).not.toContain(SECRET);
    expect(seam.change).not.toHaveBeenCalled();
  });

  it("R9-CONFIRM-ENV-PLACEHOLDER: a setting holding a secret's value prints as <value>, and the line below says so", async () => {
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["env", "set", ...scope(), `COPY=${SECRET}`, "FEATURE=on", "--secret", "API_KEY"], run.io)).toBe(2);
    const text = run.err.join("\n");
    expect(text).toContain(`To confirm: ${pasted("env set", "'COPY=<value>' FEATURE=on --secret API_KEY --yes")}`);
    expect(text).toContain("Replace <value> with the value of COPY; it is not printed.");
    expect(run.all()).not.toContain(SECRET);
  });

  it("R9-CONFIRM-ENV-UNSET: env unset without --yes prints the same command with --yes", async () => {
    const run = capture();
    expect(await deployCommand(["env", "unset", ...scope(), "FEATURE", "--timeout", "30"], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain(`To confirm: ${pasted("env unset", "FEATURE --timeout 30 --yes")}`);
    expect(seam.change).not.toHaveBeenCalled();
  });

  it("R9-CONFIRM-ENV-RELEASE: with a recorded release command the refusal also prints the command that skips it", async () => {
    writeRecord(record({ release: { command: "node migrate.js", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" } }));
    const run = capture();
    expect(await deployCommand(["env", "set", ...scope(), "FEATURE=off"], run.io)).toBe(2);
    const text = run.err.join("\n");
    expect(text).toContain("This re-runs the release command: node migrate.js");
    expect(text).toContain(`To confirm: ${pasted("env set", "FEATURE=off --yes")}`);
    expect(text).toContain(`To change the settings without running the release command: ${pasted("env set", "FEATURE=off --skip-release-command --yes")}`);
  });

  it("R9-CONFIRM-TEARDOWN: teardown without --yes prints both pasteable forms (--yes, and --keep-data, which needs no --yes)", async () => {
    const run = capture();
    expect(await deployCommand(["teardown", ...scope(), "--json"], run.io)).toBe(2);
    const text = run.err.join("\n");
    expect(text).toContain(`To delete all of it: ${pasted("teardown", "--json --yes")}`);
    expect(text).toContain(`To keep the stored runs, the access token and the images: ${pasted("teardown", "--json --keep-data")}`);
    expect(text).not.toContain("Pass --yes");
    expect(seam.teardown).not.toHaveBeenCalled();
  });
});

describe("status points at the setting values", () => {
  it("R9-STATUS-SETTINGS: the Settings line names the settings, never a value, and the command that lists their values", async () => {
    const live = record();
    seam.status.mockResolvedValue({ record: live, container: "omega-deploy-sample-r2", state: "running", url: "http://127.0.0.1:43123", health: { status: 200, body: { status: "ok" } },
      runtime: { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null } });
    const run = capture();
    expect(await deployCommand(["status", ...scope()], run.io)).toBe(0);
    expect(run.out).toContain(`  Settings   LOG_LEVEL, FEATURE (values: omega deploy env list --local-docker --project ${root} --name sample)`);
    expect(run.out.join("\n")).not.toContain("debug");
  });
});

describe("a successful local change prints how to undo it", () => {
  const changed = { name: "sample", revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3", image: "omega-deploy-sample:r3" };
  beforeEach(() => { writeRecord(record({ current: 3, revisions: [revision(1), { ...revision(2), status: "replaced" }, { ...revision(3), status: "live" }] })); });

  // Round 10 (S4): the undo is the change's direct inverse where one can be printed; the rollback form is the fallback.
  it("R9-UNDO-ENV-SET: env set prints the env set that puts the previous value back", async () => {
    seam.change.mockResolvedValue(changed);
    const run = capture();
    expect(await deployCommand(["env", "set", ...scope(), "FEATURE=off", "--yes"], run.io)).toBe(0);
    expect(run.out.join("\n")).toContain(`To undo: ${pasted("env set", "FEATURE=on --yes")}`);
  });

  it("R9-UNDO-ENV-UNSET: env unset prints the env set that puts the removed setting back", async () => {
    seam.change.mockResolvedValue(changed);
    const run = capture();
    expect(await deployCommand(["env", "unset", ...scope(), "FEATURE", "--yes"], run.io)).toBe(0);
    expect(run.out.join("\n")).toContain(`To undo: ${pasted("env set", "FEATURE=on --yes")}`);
  });

  it("R9-UNDO-SCALE: scale prints the scale back to the previous limit; from no limit (scale cannot remove one), a rollback to the revision that was live", async () => {
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "1g", cpus: 2 }, limitChanges: [{ limit: "memory", serves: "1g", was: "512m", wasRevision: 2 }, { limit: "cpus", serves: 2, was: 1.5, wasRevision: 2 }] });
    const back = capture();
    expect(await deployCommand(["scale", ...scope(), "--memory", "1g", "--cpus", "2", "--yes"], back.io)).toBe(0);
    expect(back.out.join("\n")).toContain(`To undo: ${pasted("scale", "--memory 512m --cpus 1.5 --yes")}`);
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "1g", cpus: null }, limitChanges: [{ limit: "memory", serves: "1g", was: null, wasRevision: 2 }] });
    const run = capture();
    expect(await deployCommand(["scale", ...scope(), "--memory", "1g", "--yes"], run.io)).toBe(0);
    // Round 11 (group E): a limit that was not set is undone with `none` (scale removes it); the test name is kept.
    expect(run.out.join("\n")).toContain(`To undo: ${pasted("scale", "--memory none --yes")}`);
  });

  it("R9-UNDO-SECRETS: the undo's revision recorded a secret: the line below names it as read from the environment, never a value", async () => {
    writeRecord(record({ current: 3, revisions: [revision(1), { ...revision(2), status: "replaced", environment: { env: { FEATURE: "on" }, secrets: ["API_KEY"] } },
      { ...revision(3), status: "live", environment: { env: { FEATURE: "off" }, secrets: ["API_KEY"] } }] }));
    seam.change.mockResolvedValue(changed);
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["env", "set", ...scope(), "FEATURE=off", "--yes"], run.io)).toBe(0);
    const undo = run.out.findIndex((line) => line.startsWith("To undo: "));
    expect(run.out[undo]).toBe(`To undo: ${pasted("env set", "FEATURE=on --secret API_KEY --yes")}`);
    expect(run.out[undo + 1]).toBe("  (uses API_KEY from your environment)");
    expect(run.all()).not.toContain(SECRET);
    // Not proven this machine's: no name, and the withheld note.
    seam.proven.mockResolvedValue(false);
    const unproven = capture();
    await deployCommand(["env", "set", ...scope(), "FEATURE=off", "--yes"], unproven.io);
    expect(unproven.out.join("\n")).not.toContain("uses API_KEY");
    expect(unproven.out.join("\n")).toContain("Recorded secret names are left out of the commands above");
  });

  it("R9-UNDO-IMAGE-GONE: the earlier revision's image was removed: the direct inverse still prints, the rollback form does not; none in --json", async () => {
    writeRecord(record({ current: 3, revisions: [revision(1), { ...revision(2), status: "replaced", imageRemoved: true }, { ...revision(3), status: "live" }] }));
    seam.change.mockResolvedValue(changed);
    const inverse = capture();
    expect(await deployCommand(["env", "set", ...scope(), "FEATURE=off", "--yes"], inverse.io)).toBe(0);
    expect(inverse.out.join("\n")).toContain(`To undo: ${pasted("env set", "FEATURE=on --yes")}`);
    // Added and changed at once has no single inverse, and the rollback form needs the removed image: no undo line.
    const run = capture();
    expect(await deployCommand(["env", "set", ...scope(), "FEATURE=off", "NEW_FLAG=1", "--yes"], run.io)).toBe(0);
    expect(run.all()).not.toContain("To undo");
    writeRecord(record({ current: 3, revisions: [revision(1), { ...revision(2), status: "replaced" }, { ...revision(3), status: "live" }] }));
    const json = capture();
    expect(await deployCommand(["env", "set", ...scope(), "FEATURE=off", "--yes", "--json"], json.io)).toBe(0);
    expect(json.all()).not.toContain("To undo");
  });
});
