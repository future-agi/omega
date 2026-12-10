import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { deployLocalDocker, previewLocalResetSettings, type LocalResetSettingsPreview } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX as PREFIX, LABELS, LOCAL_RECORD_SCHEMA, localNames, recordDirectory, reservePendingBootstrap,
  writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "./local-record.js";
import { withSecretsMac } from "./local-revision-mac.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture", names = localNames(PREFIX, NAME), PORT = 18097;
const IMAGE_ID = `sha256:${"a".repeat(64)}`;
let projectRoot: string;
let home: string;

beforeEach(() => {
  projectRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r12-reset-project-")));
  home = mkdtempSync(path.join(tmpdir(), "omega-r12-reset-home-"));
  cpSync(FIXTURE, projectRoot, { recursive: true });
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", randomBytes(32).toString("base64"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function liveRecord(revision: number, env: Record<string, string>, signed = true): LocalDeploymentRecord {
  const entry: LocalRevision = { revision, status: "live", envSetSettings: Object.keys(env), environment: { env, secrets: ["API_KEY"] },
    createdAt: "2026-01-01T00:00:00Z", container: names.container(revision), image: names.image(revision),
    bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64) };
  return { schema: LOCAL_RECORD_SCHEMA, prefix: PREFIX, name: NAME, port: PORT, volume: names.volume, studio: false,
    current: revision, revisions: [signed ? withSecretsMac(entry, projectRoot, NAME) : entry] };
}

function proofDocker(revision: number) {
  return vi.fn<DockerRunner>(async (args) => {
    if (args[1] !== "inspect" || !["container", "image"].includes(args[0]!)) throw new Error("Unexpected Docker operation");
    const labels = { [LABELS.owner]: createHash("sha256").update(projectRoot).digest("hex"), [LABELS.prefix]: PREFIX,
      [LABELS.name]: NAME, [LABELS.managed]: "local-docker", [LABELS.revision]: String(revision) };
    const value = args[0] === "container" ? { id: "c".repeat(64), image: IMAGE_ID, labels } : { id: IMAGE_ID, labels };
    return { code: 0, stdout: JSON.stringify(value), stderr: "" };
  });
}

it("rechecks a revision added after preflight under the lifecycle lock before building", async () => {
  const docker = proofDocker(18), options = { projectRoot, name: NAME, docker, env: { OTHER: "override" }, memory: "512m" };
  expect(await previewLocalResetSettings(options)).toBeUndefined();
  expect(docker).not.toHaveBeenCalled();
  writeLocalRecord(projectRoot, liveRecord(18, { OTHER: "recorded", FEATURE: "on", LOG_LEVEL: "info" }));
  const recordFile = path.join(recordDirectory(projectRoot, NAME), "deployment.json");
  const lock = path.join(recordDirectory(projectRoot, NAME), "lifecycle-lock.json");
  const recordBefore = readFileSync(recordFile, "utf8");
  const refused = new Error("Confirmation required");
  const callback = vi.fn((preview: LocalResetSettingsPreview | undefined) => {
    expect(existsSync(lock)).toBe(true);
    expect(preview).toEqual({ kind: "settings", fromRevision: 18, settings: [["FEATURE", "on"], ["LOG_LEVEL", "info"]], keptLimits: "; the cpu limit is kept" });
    throw refused;
  });
  await expect(deployLocalDocker({ ...options, projectPath: projectRoot, resetSettings: true, beforeResetSettings: callback })).rejects.toBe(refused);
  expect(callback).toHaveBeenCalledOnce();
  expect(existsSync(lock)).toBe(false);
  expect(readFileSync(recordFile, "utf8")).toBe(recordBefore);
  expect(docker.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([["container", "inspect"], ["image", "inspect"]]);
});

it("previews only the effective reset and withholds values from unproven or damaged lists", async () => {
  const docker = proofDocker(18), options = { projectRoot, name: NAME, docker, cpus: 1 };
  const env = { B: "2", A: "1" };
  writeLocalRecord(projectRoot, liveRecord(18, env, false));
  expect(await previewLocalResetSettings(options)).toEqual({ kind: "unproven", fromRevision: 18, keptLimits: "; the memory limit is kept" });
  expect(docker).not.toHaveBeenCalled();
  const record = liveRecord(18, env);
  writeLocalRecord(projectRoot, record);
  expect(await previewLocalResetSettings({ ...options, env: { A: "override" }, secrets: { B: "override" } })).toBeUndefined();
  expect(await previewLocalResetSettings({ ...options, env: { A: "override" }, memory: "1g" }))
    .toEqual({ kind: "settings", fromRevision: 18, settings: [["B", "2"]], keptLimits: "" });
  writeLocalRecord(projectRoot, { ...record, revisions: [{ ...record.revisions[0]!, envSetSettings: ["A", "A"] }] });
  expect(await previewLocalResetSettings(options)).toEqual({ kind: "damaged", description: "A (recorded as set with env set on revision 18, in a damaged list)",
    keptLimits: "; the memory limit is kept" });
});

it("lets the locked callback refuse a pending bootstrap without running recovery", async () => {
  const docker = proofDocker(18), options = { projectRoot, name: NAME, docker };
  const record = liveRecord(18, {}), candidate = liveRecord(19, { FEATURE: "on" }).revisions[0]!;
  reservePendingBootstrap(projectRoot, { ...record, revisions: [...record.revisions, { ...candidate, status: "failed" }] }, 0,
    { revision: 19, expectedAdmissionGeneration: 1, controlPort: PORT });
  expect(await previewLocalResetSettings(options)).toEqual({ kind: "pending" });
  const refused = new Error("Confirmation required");
  const callback = vi.fn((preview: LocalResetSettingsPreview | undefined) => {
    expect(preview).toEqual({ kind: "pending" });
    throw refused;
  });
  await expect(deployLocalDocker({ ...options, projectPath: projectRoot, resetSettings: true, beforeResetSettings: callback })).rejects.toBe(refused);
  expect(callback).toHaveBeenCalledOnce();
  expect(docker).not.toHaveBeenCalled();
});

it("treats a pending bootstrap with no recorded settings as a reset no-op", async () => {
  const docker = proofDocker(18), options = { projectRoot, name: NAME, docker };
  const record = liveRecord(18, {}), candidate = liveRecord(19, {}).revisions[0]!;
  reservePendingBootstrap(projectRoot, { ...record, revisions: [...record.revisions, { ...candidate, status: "failed" }] }, 0,
    { revision: 19, expectedAdmissionGeneration: 1, controlPort: PORT });
  expect(await previewLocalResetSettings(options)).toBeUndefined();
  expect(docker).not.toHaveBeenCalled();
});

it("logs the no-op after the locked check and proceeds to Docker", async () => {
  const stop = new Error("Docker operation reached");
  const docker = vi.fn<DockerRunner>(async () => { throw stop; });
  const log = vi.fn();
  const beforeResetSettings = vi.fn((preview: LocalResetSettingsPreview | undefined) => {
    expect(preview).toBeUndefined();
    expect(docker).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
  await expect(deployLocalDocker({ projectPath: projectRoot, name: NAME, docker, log, resetSettings: true, beforeResetSettings })).rejects.toBe(stop);
  expect(beforeResetSettings).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith("--reset-settings: nothing to drop (no setting set with env set would be dropped).");
  expect(docker).toHaveBeenCalled();
});
