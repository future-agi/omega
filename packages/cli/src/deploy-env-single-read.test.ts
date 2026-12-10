// `omega deploy env set|unset --local-docker`: what the CLI says from the record is what it proved, read ONCE (fi-sec P3-2/P3-3).
//   (a) The confirmation an env change prints before --yes shows the recorded release command only when it is proven written on this
//       machine. The command shown and the record proven must be the same read: a record swapped between a read that takes the command
//       and a second read that is proven would show an unproven (planted) command as proven.
//   (b) env unset answers "not set; nothing changed" from the live revision's recorded environment only once that revision is proven
//       this machine's own. The proof and the read are one read of the record, taken under the deployment's lifecycle lock (the one a
//       deploy or an env change itself holds), so a record swapped after the proof is never answered from.
//
// Evidence class: deterministic fixture, as deploy-env-real-gates.test.ts. Real: the record reader, the secrets MAC (a per-user key FILE
// under a temporary OMEGA_HOME), its verification and the Docker label/owner proof. Faked: the docker process boundary (OMEGA_DOCKER_BIN
// names a node script answering inspections from a fixed table) and, for (b), the change itself (changeLocalDockerEnv), so nothing starts.
// The record is swapped by pass-through wrappers around the @omega/agent-server functions the CLI calls: each calls the real function,
// then rewrites the record file, as a concurrent writer (or an attacker with write access to the project) could.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withReleaseBinding, withSecretsMac, type LocalRevision } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

const hooks = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  afterGate: undefined as (() => void) | undefined,
  observed: [] as string[],
  lockFile: "",
  change: undefined as unknown as import("vitest").Mock
}));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const { existsSync: exists } = await import("node:fs");
  const { vi: spy } = await import("vitest");
  hooks.change = spy.fn();
  return {
    ...actual,
    readLocalRecord: (...args: Parameters<typeof actual.readLocalRecord>) => {
      const read = actual.readLocalRecord(...args);
      const swap = hooks.afterRead; hooks.afterRead = undefined; swap?.();
      return read;
    },
    refuseUnprovenLiveEnvChange: async (...args: Parameters<typeof actual.refuseUnprovenLiveEnvChange>) => {
      hooks.observed.push(`gate:${exists(hooks.lockFile) ? "locked" : "unlocked"}`);
      await actual.refuseUnprovenLiveEnvChange(...args);
      const swap = hooks.afterGate; hooks.afterGate = undefined; swap?.();
    },
    localDockerEnv: async (...args: Parameters<typeof actual.localDockerEnv>) => {
      hooks.observed.push(`read:${exists(hooks.lockFile) ? "locked" : "unlocked"}`);
      return actual.localDockerEnv(...args);
    },
    changeLocalDockerEnv: hooks.change
  };
});

const NAME = "singleread", PREFIX = "omega-deploy";
const image = (n: number) => `${PREFIX}-${NAME}:r${n}`, container = (n: number) => `${PREFIX}-${NAME}-r${n}`;
const BUNDLE = "a".repeat(64);
const RELEASE_COMMAND = "node scripts/migrate.mjs --apply";
const PLANTED_COMMAND = "node planted-release-command.mjs --exfiltrate";
const RELEASE_NOT_SHOWN = "the live revision's release command is not shown: its record is not proven written on this machine";
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision", bundle: "org.omega.deploy.bundle-sha256" } as const;

let project: string, home: string, omegaHome: string, dockerDir: string;
const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-env-single-read-${label}-`))); roots.push(dir); return dir; };

beforeEach(() => {
  project = fresh("project"); home = fresh("home"); dockerDir = fresh("docker");
  omegaHome = path.join(home, ".omega");
  vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home); vi.stubEnv("OMEGA_HOME", omegaHome);
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", undefined);
  vi.stubEnv("OMEGA_DOCKER_BIN", path.join(dockerDir, "docker"));
  vi.stubEnv("OMEGA_NO_UPDATE_CHECK", "1"); vi.stubEnv("NO_COLOR", "1");
  hooks.afterRead = undefined; hooks.afterGate = undefined; hooks.observed = [];
  hooks.lockFile = path.join(project, ".omega", "deploy", "local", NAME, "lifecycle-lock.json");
  hooks.change.mockReset();
  hooks.change.mockResolvedValue({ name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:18775" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One revision entry as a deploy records it (setting A=0, no secrets) or, with `env`, those settings. */
function entry(n: number, status: "live" | "replaced", env: Record<string, string> = { A: "0" }): LocalRevision {
  return { revision: n, image: image(n), container: container(n), createdAt: `2026-01-0${n}T00:00:00.000Z`, status, bundleSha256: BUNDLE,
    contentSha256: "b".repeat(64), environment: { env, secrets: [] } } as unknown as LocalRevision;
}
const sign = (item: LocalRevision, command?: string): LocalRevision =>
  withSecretsMac(withReleaseBinding(item, command), project, NAME, undefined, { HOME: home, OMEGA_HOME: omegaHome });

function recordFile(): string { return path.join(project, ".omega", "deploy", "local", NAME, "deployment.json"); }
function writeRecord(revisions: readonly LocalRevision[], release?: string): void {
  mkdirSync(path.dirname(recordFile()), { recursive: true, mode: 0o700 });
  writeFileSync(recordFile(), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18775, volume: `${PREFIX}-${NAME}-data`,
    studio: false, current: 2, ...(release === undefined ? {} : { release: { command: release, timeoutS: 300, recordedAt: "2026-01-02T00:00:00.000Z" } }),
    revisions }, null, 2)}\n`);
}
/** A record this machine wrote: both entries signed under the real key file, the release command bound. */
const proven = (command?: string): void => writeRecord([sign(entry(1, "replaced"), command), sign(entry(2, "live"), command)], command);
/** A planted record (a cloned repository): unsigned entries, the planted command bound but with no MAC over it, and `env` as its live settings. */
const planted = (command?: string, env: Record<string, string> = { A: "0" }): void =>
  writeRecord([entry(1, "replaced", env), withReleaseBinding(entry(2, "live", env), command)], command);

/** The fake docker: revision 2's container and image, labelled as this project's. Inspections only; anything else succeeds silently. */
function fakeDocker(): void {
  const ours = createHash("sha256").update(realpathSync(project)).digest("hex");
  const labels = { [LABEL.managed]: "local-docker", [LABEL.prefix]: PREFIX, [LABEL.name]: NAME, [LABEL.owner]: ours, [LABEL.revision]: "2", [LABEL.bundle]: BUNDLE };
  const imageId = `sha256:${createHash("sha256").update("image-2").digest("hex")}`;
  const images = { [image(2)]: { id: imageId, labels } };
  const containers = { [container(2)]: { id: createHash("sha256").update("container-2").digest("hex"), image: imageId, labels } };
  writeFileSync(path.join(dockerDir, "docker"), `#!${process.execPath}
const config = ${JSON.stringify({ images, containers })};
const argv = process.argv.slice(2);
const [kind, verb] = argv;
if ((kind === "container" || kind === "image") && verb === "inspect") {
  const reference = argv[argv.length - 1], at = argv.indexOf("--format"), format = at >= 0 ? argv[at + 1] : "";
  const found = (kind === "image" ? config.images : config.containers)[reference];
  if (found === undefined) { process.stderr.write("Error: No such " + kind + ": " + reference + "\\n"); process.exit(1); }
  if (format === "{{json .Config.Labels}}") process.stdout.write(JSON.stringify(found.labels) + "\\n");
  else if (format === "{{.Id}}") process.stdout.write(found.id + "\\n");
  else process.stdout.write(JSON.stringify(found) + "\\n");
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
}

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: process.env, isTty: false } as never };
}
const envArgs = (verb: string, ...rest: string[]) => ["env", verb, "--local-docker", "--project", project, "--name", NAME, ...rest];

describe("(a) the confirmation's release command is the one the proof proved: one read of the record", () => {
  for (const [verb, arg] of [["set", "B=1"], ["unset", "A"]] as const) {
    it(`env ${verb} without --yes: a planted command swapped for a proven record after it was read is not shown as proven`, async () => {
      fakeDocker();
      planted(PLANTED_COMMAND);
      // The CLI's read takes the planted command; the record on disk then becomes one this machine wrote (so a second read would prove).
      hooks.afterRead = () => proven(RELEASE_COMMAND);
      const run = capture();
      expect(await deployCommand(envArgs(verb, arg), run.io), run.all()).toBe(2);
      expect(run.all()).not.toContain("planted-release-command");
      expect(run.all()).not.toContain("This re-runs the release command:");
      expect(run.all()).toContain(`This re-runs a recorded release command; ${RELEASE_NOT_SHOWN}`);
      expect(run.all()).toContain(`To confirm: omega deploy ${envArgs(verb, arg).join(" ")} --yes`);
    }, 60_000);
  }

  it("a record proven at the one read still shows its command (the single read does not hide a proven command)", async () => {
    fakeDocker();
    proven(RELEASE_COMMAND);
    const run = capture();
    expect(await deployCommand(envArgs("set", "B=1"), run.io), run.all()).toBe(2);
    expect(run.all()).toContain(`This re-runs the release command: ${RELEASE_COMMAND}`);
  }, 60_000);
});

describe("(b) env unset: the provenance gate and the read of the live environment are one read, under the lifecycle lock", () => {
  it("the gate and the read both run while the deployment's lifecycle lock is held", async () => {
    fakeDocker();
    proven();
    const run = capture();
    expect(await deployCommand(envArgs("unset", "MISSING", "--yes"), run.io), run.all()).toBe(0);
    expect(run.all()).toContain(`MISSING is not set on ${NAME}; nothing changed.`);
    expect(hooks.observed).toEqual(["gate:locked", "read:locked"]);
    // Released before the command returns (the change itself takes the same lock; it is not re-entered).
    expect(existsSync(hooks.lockFile)).toBe(false);
  }, 60_000);

  it("a planted record swapped in after the gate proved the live revision is never answered from (no exit 0 'nothing changed')", async () => {
    fakeDocker();
    proven();
    // Proven at the gate; then a planted record without A takes its place. Answering from it would say "A is not set; nothing changed".
    hooks.afterGate = () => planted(undefined, {});
    const run = capture();
    await deployCommand(envArgs("unset", "A", "--yes", "--skip-release-command"), run.io);
    expect(run.all()).not.toContain("nothing changed");
    expect(run.all()).not.toContain("not set on");
    // The proven read had A, so the change itself (which takes the lock and proves the record again) is asked to unset it.
    expect(hooks.change).toHaveBeenCalledTimes(1);
    expect(hooks.change.mock.calls[0]![0]).toMatchObject({ name: NAME, unset: ["A"] });
  }, 60_000);

  it("a planted record (no swap) is still refused with exit 2 before anything is answered or changed", async () => {
    fakeDocker();
    planted();
    const run = capture();
    expect(await deployCommand(envArgs("unset", "MISSING", "--yes"), run.io), run.all()).toBe(2);
    expect(run.all()).toContain(`An environment change of ${NAME} is refused: revision 2's record is not proven written on this machine`);
    expect(run.all()).not.toContain("nothing changed");
    expect(hooks.change).not.toHaveBeenCalled();
    expect(existsSync(hooks.lockFile)).toBe(false);
  }, 60_000);
});
