// `omega deploy stop|start --local-docker` for an UNMANAGED deployment (no managed authority, so no fenced control
// path): `docker stop --time <drain>` / `docker start` of the live revision's container, found by its recorded name and
// then used by its immutable id only when it is proven this deployment's UNMANAGED boot of the live revision (below). Runs
// inside the lifecycle lock the caller (controlLocalLocked) holds. A stopped deployment keeps its record, image, volume and runs.
//
// A record can be copied or planted, and one that merely omits "managed" lands here. The owner, name and prefix labels alone do
// not single out the live boot: every container of the deployment carries them, each with managed=local-docker (runArgs for every
// revision's boot, managed or not; ensureLocalPostgres for the Postgres run store; the front). So the container must also carry
// managed=local-docker and the live revision's revision label (the Postgres and front containers carry no revision label, another
// revision's boot carries its own), and its command must not run the revision control (--revision-mode): a managed boot carries
// exactly the labels an unmanaged one does, and stopping or starting it outside the fenced control path would bypass its admission
// fence. Anything else is refused as LiveRevisionUnproven, the managed path's proof refusal, so the CLI exits 2 for it as well, with
// fixed text that names only the revision number and the deployment. A container Docker does not hold stays the plain refusal
// (exit 1): it is gone, not foreign.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dockerOk, spawnDocker, type DockerRunner } from "./docker-runner.js";
import { CONTAINER_STOP_TIMEOUT_S } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
// local-docker.ts imports this module too (as local-docker-rotate-token.ts imports it); the class is only read when a refusal is
// thrown, long after both modules have finished loading, so the cycle never meets an uninitialised binding.
import { dockerSaysNoSuchContainer, LiveRevisionUnproven, LocalContainerMissing } from "./local-docker.js";
import { recordedResumeStop, type LocalResumeConfirmation } from "./local-runtime-stop.js";
import { LABELS, LocalDeployError, localRecordGeneration, readLocalRecord, recordDrainTimeoutS, writeLocalRecord } from "./local-record.js";

// The command is read for one flag only (--revision-mode, which only a managed boot runs); the environment, which holds secret
// values, is not read.
const IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}},"cmd":{{json .Config.Cmd}}}';

export async function controlUnmanagedLocked(options: {
  readonly projectRoot: string; readonly name: string; readonly docker?: DockerRunner; readonly healthTimeoutMs?: number;
  readonly request?: { readonly by?: string; readonly reason?: string };
  readonly confirmResume?: LocalResumeConfirmation;
}, verb: "stop" | "resume") {
  const docker = (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker();
  const record = readLocalRecord(options.projectRoot, options.name);
  if (record === undefined) throw new LocalDeployError(`${options.name} has no local deployment record.`);
  if (Object.hasOwn(record, "pendingCutover") || Object.hasOwn(record, "pendingBootstrap")) {
    throw new LocalDeployError("A cutover is pending; finish it with omega deploy --local-docker before stopping or starting.");
  }
  const item = record.current === null ? undefined : record.revisions.find((entry) => entry.revision === record.current);
  if (item === undefined) throw new LocalDeployError(`${options.name} has no live revision to ${verb === "stop" ? "stop" : "start"}.`);
  const owner = createHash("sha256").update(realpathSync(options.projectRoot)).digest("hex");
  const found = await docker(["container", "inspect", "--format", IDENTITY, item.container]);
  if (found.code !== 0) throw dockerSaysNoSuchContainer(found) ? new LocalContainerMissing(verb, options.name, item.revision) : new LocalDeployError(`The record names no container of this deployment for revision ${item.revision}; deploy again with omega deploy --local-docker.`);
  let id: string | undefined;
  try {
    const inspected = JSON.parse(found.stdout) as { id?: unknown; labels?: unknown; cmd?: unknown };
    const labels = inspected.labels !== null && typeof inspected.labels === "object" ? inspected.labels as Record<string, unknown> : {};
    const label = (key: string) => Object.hasOwn(labels, key) ? labels[key] : undefined;
    // No command override (null) is the image's own CMD, which never runs the revision control; anything but strings is not evidence.
    const cmd = Object.hasOwn(inspected, "cmd") ? inspected.cmd : undefined;
    const unmanagedBoot = cmd === null || (Array.isArray(cmd) && cmd.every((arg) => typeof arg === "string") && !cmd.includes("--revision-mode"));
    if (typeof inspected.id === "string" && /^[0-9a-f]{64}$/.test(inspected.id) && label(LABELS.owner) === owner
      && label(LABELS.name) === options.name && label(LABELS.prefix) === record.prefix && label(LABELS.managed) === "local-docker"
      && label(LABELS.revision) === String(item.revision) && unmanagedBoot) id = inspected.id;
  } catch { /* Incomplete ownership evidence is not permission to change a container. */ }
  if (id === undefined) {
    throw new LiveRevisionUnproven(`${verb === "stop" ? "Stopping" : "Starting"} ${options.name} is refused: the container recorded for live revision ${item.revision} cannot be verified as this deployment's unmanaged boot of that revision (its labels do not name this project, deployment and revision, or it is a managed boot that only the fenced control path may stop or start), so nothing was stopped or started. If this project's deployment record was copied from elsewhere, remove .omega/deploy/local/${options.name} and deploy again.`, item.revision);
  }
  const generation = localRecordGeneration(record);
  if (verb === "stop") {
    await dockerOk(docker, ["stop", "--time", String(recordDrainTimeoutS(record) ?? CONTAINER_STOP_TIMEOUT_S), id]);
    const by = options.request?.by ?? "omega deploy";
    writeLocalRecord(options.projectRoot, { ...record, stopped: record.stopped ?? { at: new Date().toISOString(), by, cancelInFlight: false,
      ...(options.request?.reason === undefined ? {} : { reason: options.request.reason }) } }, generation);
  } else {
    // Only the recorded stop: `docker start` never clears the runtime's own stop state (a Studio stop stays in effect), so it needs no confirming.
    if (Object.hasOwn(options, "confirmResume") && typeof options.confirmResume === "function") await options.confirmResume(recordedResumeStop(record.stopped), true);
    await dockerOk(docker, ["start", id]);
    await waitForHealth(`http://127.0.0.1:${record.port}`, { revision: item.revision, timeoutMs: options.healthTimeoutMs ?? 120_000 });
    writeLocalRecord(options.projectRoot, { ...record, stopped: null }, generation);
  }
  return { complete: true as const, replicas: [{ id: id.slice(0, 12), outcome: verb === "stop" ? "stopped" : "resumed", attempts: 1 }] };
}
