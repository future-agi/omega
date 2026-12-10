// `omega deploy restart --local-docker`: bounce the live revision's container in place. The same container
// (found by its recorded name, then used by its immutable id), the same image and revision; Docker stops it
// with the revision's recorded drain window, starts it again, and /health must answer for that revision.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dockerOk, spawnDocker, type DockerRunner } from "./docker-runner.js";
import { CONTAINER_STOP_TIMEOUT_S } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { restartManagedBoot } from "./local-docker.js";
import { LABELS, LocalDeployError, readLocalRecord, recordDrainTimeoutS, withLocalLifecycle } from "./local-record.js";

export interface LocalRestart { readonly name: string; readonly revision: number; readonly container: string; readonly url: string; readonly drainTimeoutS: number }

const IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';

export async function restartLocalDocker(options: {
  readonly projectRoot: string; readonly name: string; readonly docker?: DockerRunner; readonly healthTimeoutMs?: number;
  readonly log?: (line: string) => void;
}): Promise<LocalRestart | undefined> {
  const root = options.projectRoot, name = options.name;
  const docker = (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker();
  const timeoutMs = (Object.hasOwn(options, "healthTimeoutMs") ? options.healthTimeoutMs : undefined) ?? 120_000;
  const log = (Object.hasOwn(options, "log") ? options.log : undefined) ?? (() => {});
  return withLocalLifecycle(root, name, "deploy", async () => {
    const record = readLocalRecord(root, name);
    if (record === undefined) return undefined;
    // A start clears the stop by writing `stopped: null`: only a stop that is set refuses.
    if (Object.hasOwn(record, "pendingCutover") || Object.hasOwn(record, "pendingBootstrap") || record.stopped != null) {
      throw new LocalDeployError("A cutover is pending or the deployment is stopped; finish it with omega deploy --local-docker before restarting.");
    }
    const item = record.current === null ? undefined : record.revisions.find((entry) => entry.revision === record.current);
    if (item === undefined) throw new LocalDeployError(`${name} has no live revision to restart.`);
    const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
    const found = await docker(["container", "inspect", "--format", IDENTITY, item.container]);
    let id: string | undefined;
    if (found.code === 0) {
      try {
        const inspected: unknown = JSON.parse(found.stdout), labels: unknown = Object.hasOwn(inspected as object, "labels") ? (inspected as { labels: unknown }).labels : undefined;
        const field = (key: string) => labels !== null && typeof labels === "object" && Object.hasOwn(labels, key) ? (labels as Record<string, unknown>)[key] : undefined;
        const candidate = (inspected as { id?: unknown }).id;
        if (typeof candidate === "string" && /^[0-9a-f]{64}$/.test(candidate) && field(LABELS.owner) === owner && field(LABELS.name) === name && field(LABELS.prefix) === record.prefix) id = candidate;
      } catch { /* Incomplete ownership evidence is not permission to restart. */ }
    }
    if (id === undefined) throw new LocalDeployError(`The record names no container of this deployment for revision ${item.revision}; deploy again with omega deploy --local-docker.`);
    const drainTimeoutS = recordDrainTimeoutS(record) ?? CONTAINER_STOP_TIMEOUT_S;
    log(`restarting revision ${item.revision} (stop window ${drainTimeoutS} s)`);
    const url = `http://127.0.0.1:${record.port}`;
    if (Object.hasOwn(record, "managed")) {
      // A managed boot cannot just `docker restart`: its runtime writes a new receipt, which the record must follow.
      const boot = await restartManagedBoot({ docker, root, name, oldId: id, owner, drainTimeoutS, timeoutMs });
      return { name, revision: item.revision, container: boot.containerId.slice(0, 12), url, drainTimeoutS };
    }
    await dockerOk(docker, ["restart", "--time", String(drainTimeoutS), id]);
    await waitForHealth(url, { revision: item.revision, timeoutMs });
    return { name, revision: item.revision, container: id.slice(0, 12), url, drainTimeoutS };
  });
}
