// The provenance proofs and the recorded-environment reader answer about the record a caller already read, when it hands one over
// (fi-sec P3-2/P3-3). The record lives in the project directory, so it can change between two reads: a caller that takes a release
// command or a live environment from its read and then asks a proof that reads the file again would vouch for a record it never used.
// With `record`, recordedReleaseProvenHere, revisionNamesProvenHere, localDeploymentOwnedHere, refuseUnprovenLiveEnvChange and
// localDockerEnv prove and answer from THAT record; withLocalRecordLocked reads it once under the deployment's lifecycle lock.
// Evidence class: deterministic fixture. Real: the record reader, the secrets MAC under a per-user key file in a temporary OMEGA_HOME and
// its verification, the lifecycle lock. Faked: Docker (a DockerRunner answering label inspections from a fixed table).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { localDockerEnv } from "./local-docker-env.js";
import { localDeploymentOwnedHere, recordedReleaseProvenHere, revisionNamesProvenHere } from "./local-docker-proof.js";
import { LiveRevisionUnproven, refuseUnprovenLiveEnvChange } from "./local-docker.js";
import { LABELS, readLocalRecord, withLocalLifecycle, withLocalRecordLocked, type LocalDeploymentRecord, type LocalRevision } from "./local-record.js";
import { withReleaseBinding, withSecretsMac } from "./local-revision-mac.js";

const NAME = "singleread", PREFIX = "omega-deploy";
const image = (n: number) => `${PREFIX}-${NAME}:r${n}`, container = (n: number) => `${PREFIX}-${NAME}-r${n}`;
const BUNDLE = "a".repeat(64), COMMAND = "node scripts/migrate.mjs --apply", PLANTED = "node planted-release-command.mjs --exfiltrate";
let project: string, home: string, omegaHome: string;
const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-single-read-${label}-`))); roots.push(dir); return dir; };

beforeEach(() => {
  project = fresh("project"); home = fresh("home"); omegaHome = path.join(home, ".omega");
  vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home); vi.stubEnv("OMEGA_HOME", omegaHome); vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function entry(n: number, status: "live" | "replaced", env: Record<string, string> = { A: "0" }): LocalRevision {
  return { revision: n, image: image(n), container: container(n), createdAt: `2026-01-0${n}T00:00:00.000Z`, status, bundleSha256: BUNDLE,
    contentSha256: "b".repeat(64), environment: { env, secrets: [] } } as unknown as LocalRevision;
}
const sign = (item: LocalRevision, command?: string): LocalRevision => withSecretsMac(withReleaseBinding(item, command), project, NAME, undefined, { HOME: home, OMEGA_HOME: omegaHome });
const recordFile = (): string => path.join(project, ".omega", "deploy", "local", NAME, "deployment.json");
function writeRecord(revisions: readonly LocalRevision[], release?: string): LocalDeploymentRecord {
  mkdirSync(path.dirname(recordFile()), { recursive: true, mode: 0o700 });
  writeFileSync(recordFile(), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18776, volume: `${PREFIX}-${NAME}-data`,
    studio: false, current: 2, ...(release === undefined ? {} : { release: { command: release, timeoutS: 300, recordedAt: "2026-01-02T00:00:00.000Z" } }), revisions }, null, 2)}\n`);
  return readLocalRecord(project, NAME)!;
}
const proven = (command?: string): LocalDeploymentRecord => writeRecord([sign(entry(1, "replaced"), command), sign(entry(2, "live"), command)], command);
const planted = (command?: string, env: Record<string, string> = { A: "0" }): LocalDeploymentRecord =>
  writeRecord([entry(1, "replaced", env), withReleaseBinding(entry(2, "live", env), command)], command);

/** Docker holding revision 2's container and image as this project's. */
function docker(): DockerRunner {
  const labels = { [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [LABELS.revision]: "2", [LABELS.bundle]: BUNDLE,
    [LABELS.owner]: createHash("sha256").update(realpathSync(project)).digest("hex") };
  const imageId = `sha256:${"1".repeat(64)}`;
  return async (args) => {
    const reference = args.at(-1), format = args[args.indexOf("--format") + 1];
    if (args[0] === "image" && args[1] === "inspect" && reference === image(2)) {
      return { code: 0, stdout: format === "{{json .Config.Labels}}" ? JSON.stringify(labels) : JSON.stringify({ id: imageId, labels }), stderr: "" };
    }
    if (args[0] === "container" && args[1] === "inspect" && reference === container(2)) return { code: 0, stdout: JSON.stringify({ id: "2".repeat(64), image: imageId, labels }), stderr: "" };
    return { code: 1, stdout: "", stderr: "Error: No such object" };
  };
}

describe("the proofs prove the record they are handed, not a second read of the file", () => {
  it("recordedReleaseProvenHere: a planted record handed over is not proven though the file now holds a proven one", async () => {
    const read = planted(PLANTED);
    proven(COMMAND);
    expect(await recordedReleaseProvenHere({ projectRoot: project, name: NAME, docker: docker() })).toBe(true);
    expect(await recordedReleaseProvenHere({ projectRoot: project, name: NAME, docker: docker(), record: read })).toBe(false);
    expect(await revisionNamesProvenHere({ projectRoot: project, name: NAME, revision: 2, docker: docker(), record: read })).toBe(false);
  });

  it("recordedReleaseProvenHere: a proven record handed over is proven though the file was since replaced by a planted one", async () => {
    const read = proven(COMMAND);
    planted(PLANTED);
    expect(await recordedReleaseProvenHere({ projectRoot: project, name: NAME, docker: docker() })).toBe(false);
    expect(await recordedReleaseProvenHere({ projectRoot: project, name: NAME, docker: docker(), record: read })).toBe(true);
  });

  it("localDeploymentOwnedHere: an undefined record handed over (no deployment at the read) proves nothing", async () => {
    proven(COMMAND);
    expect(await localDeploymentOwnedHere({ projectRoot: project, name: NAME, docker: docker(), record: undefined })).toBe(false);
  });

  it("refuseUnprovenLiveEnvChange: refuses a planted record handed over, though the file now holds a proven one", async () => {
    const read = planted();
    proven();
    await expect(refuseUnprovenLiveEnvChange({ projectRoot: project, name: NAME, docker: docker() })).resolves.toBeUndefined();
    await expect(refuseUnprovenLiveEnvChange({ projectRoot: project, name: NAME, docker: docker(), record: read })).rejects.toBeInstanceOf(LiveRevisionUnproven);
  });

  it("localDockerEnv: answers from the record handed over, not from the file", async () => {
    const read = proven();
    planted(undefined, {});
    expect(await localDockerEnv({ projectRoot: project, name: NAME })).toMatchObject({ revision: 2, env: {} });
    expect(await localDockerEnv({ projectRoot: project, name: NAME, record: read })).toMatchObject({ revision: 2, live: true, recorded: true, env: { A: "0" } });
    expect(await localDockerEnv({ projectRoot: project, name: NAME, record: undefined })).toBeUndefined();
  });
});

describe("withLocalRecordLocked: one read of the record, under the lifecycle lock", () => {
  const lock = (): string => path.join(project, ".omega", "deploy", "local", NAME, "lifecycle-lock.json");

  it("hands the record read under the lock to its callback and releases the lock afterwards", async () => {
    proven();
    const seen = await withLocalRecordLocked(project, NAME, async (record) => ({ locked: existsSync(lock()), current: record?.current }));
    expect(seen).toEqual({ locked: true, current: 2 });
    expect(existsSync(lock())).toBe(false);
  });

  it("waits for a lifecycle operation in progress (the record is not read while a deploy or change holds the lock)", async () => {
    proven();
    const order: string[] = [];
    let release!: () => void;
    const held = withLocalLifecycle(project, NAME, "deploy", () => new Promise<void>((resolve) => { order.push("held"); release = () => { order.push("released"); resolve(); }; }));
    await vi.waitFor(() => expect(order).toEqual(["held"]));
    const reading = withLocalRecordLocked(project, NAME, async () => { order.push("read"); });
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await held; await reading;
    expect(order).toEqual(["held", "released", "read"]);
  });

  it("no deployment: the callback gets undefined and no lock directory is created", async () => {
    expect(await withLocalRecordLocked(project, NAME, async (record) => record)).toBeUndefined();
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
  });
});
