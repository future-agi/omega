// Round 10 review follow-ups (RED first): a scale given --env or --secret is undone by the rollback form (its inverse would keep them);
// an env undo never prints a previous value that looks like a credential (a sensitive name, or a secret shape such as URL userinfo).
// Round 10, group A harness:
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
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r10-review-")));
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

describe("review follow-ups: the direct inverse is printed only when it restores the earlier state and prints no credential", () => {
  it("R10R-SCALE-ENV: a scale that also set --env is undone by the rollback form, never by a scale that keeps the setting", async () => {
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "1g", cpus: null }, limitChanges: [{ limit: "memory", serves: "1g", was: "512m", wasRevision: 2 }] });
    const run = capture();
    expect(await deployCommand(["scale", ...scope(), "--memory", "1g", "--env", "FOO=bar", "--yes"], run.io)).toBe(0);
    expect(run.out).toContain(`To undo: ${pasted("rollback 2", "--yes")}`);
    expect(run.out.join("\n")).not.toContain(`To undo: ${pasted("scale", "--memory 512m")}`);
  });

  it("R10R-SCALE-SECRET: a scale that also passed --secret is undone by the rollback form", async () => {
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "1g", cpus: null }, limitChanges: [{ limit: "memory", serves: "1g", was: "512m", wasRevision: 2 }] });
    const run = capture({ NEWSEC: SECRET });
    expect(await deployCommand(["scale", ...scope(), "--memory", "1g", "--secret", "NEWSEC", "--yes"], run.io)).toBe(0);
    expect(run.out.join("\n")).toContain(`To undo: ${pasted("rollback 2", "")}`);
    expect(run.out.join("\n")).not.toContain(`To undo: ${pasted("scale", "")}`);
    expect(run.all()).not.toContain(SECRET);
  });

  it.each([
    ["DATABASE_URL", "postgres://admin:hunter2@db:5432/app", "hunter2"],
    ["STRIPE_KEY_OLD", "plain-looking-value", "plain-looking-value"],
    ["SESSION_TOKEN", "abc", "SESSION_TOKEN=abc"],
    ["GREETING", "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "sk-ant-api03"]
  ])("R10R-SENSITIVE: unsetting %s never prints its previous value in the undo line: the rollback form instead", async (key, value, leak) => {
    const env = environment({ LOG_LEVEL: "debug", FEATURE: "on", [key]: value });
    writeRecord(history(env, env));
    const run = capture();
    expect(await deployCommand(["env", "unset", ...scope(), key, "--yes"], run.io)).toBe(0);
    expect(run.all()).not.toContain(leak);
    expect(run.out).toContain(`To undo: ${pasted("rollback 2", "--yes")}`);
  });

  it("R10R-PLAIN: a plain previous value is still undone by env set (the guard does not hide ordinary settings)", async () => {
    const run = capture();
    expect(await deployCommand(["env", "unset", ...scope(), "FEATURE", "--yes"], run.io)).toBe(0);
    expect(run.out).toContain(`To undo: ${pasted("env set", "FEATURE=on --yes")}`);
  });
});
