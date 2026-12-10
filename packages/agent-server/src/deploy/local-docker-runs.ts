// `omega deploy run-history --local-docker`: one concern. The live runtime's own run index (GET /studio/v1/runs on its
// loopback port), read with the deployment token as a bearer HEADER (never argv, never a URL), mapped to the control
// plane's run-history page: ended runs only (succeeded, failed, cancelled, interrupted), newest first, replica 0 (one
// local container). The cursor is an opaque offset this helper writes and reads back.
import { DEPLOYMENT_RUNS_CURSOR_MAX, DEPLOYMENT_RUN_STATUSES, type DeploymentRunRecord, type DeploymentRuns } from "./deployment-runs.js";
import { spawnDocker, type DockerRunner } from "./docker-runner.js";
import { liveLoopbackBoot, loopbackBearerGate, readTokenFile } from "./local-docker-ops.js";
import { LocalDeployError, readLocalRecord, tokenFileOf } from "./local-record.js";
import { localStartCommand } from "./local-runtime-stop.js";

/** The options for reading the run history of a local Docker deployment. */
export interface LocalDockerRunHistoryOptions {
  readonly projectRoot: string;
  readonly name: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly fetch?: typeof fetch;
  /** The Docker runner the loopback bearer gate asks (default spawnDocker()). */
  readonly docker?: DockerRunner;
}

const CURSOR = /^o(0|[1-9][0-9]{0,15})$/u;
const own = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/** One page of the live runtime's run index, or undefined when no local deployment has this name. */
export async function localDockerRunHistory(options: LocalDockerRunHistoryOptions): Promise<DeploymentRuns | undefined> {
  const record = readLocalRecord(options.projectRoot, options.name);
  if (record === undefined) return undefined;
  // A start clears the stop by writing `stopped: null`: only a stop that is set refuses.
  if (record.stopped != null) throw new LocalDeployError(`${options.name} is stopped, so its run index is not served. Start it with ${localStartCommand(record.stopped)}.`);
  if (options.cursor !== undefined && (options.cursor.length > DEPLOYMENT_RUNS_CURSOR_MAX || !CURSOR.test(options.cursor))) throw new LocalDeployError("--cursor is not a cursor this deployment's run-history printed.");
  const offset = options.cursor === undefined ? 0 : Number(options.cursor.slice(1)), limit = options.limit ?? 50;
  // The token goes only to the live boot's own port, proven this deployment's container on a local Docker daemon
  // (loopbackBearerGate). Otherwise nothing is read or sent.
  const docker = options.docker ?? spawnDocker();
  const boot = await liveLoopbackBoot(docker, options.projectRoot, options.name, record);
  if (boot === undefined || !await loopbackBearerGate(docker, boot.id, boot.port)) {
    throw new LocalDeployError(`${options.name}'s run index is unavailable: its port cannot be verified as this deployment's container on a local Docker daemon. Check omega deploy status --local-docker.`);
  }
  const token = readTokenFile(tokenFileOf(options.projectRoot, options.name));
  if (token === undefined) throw new LocalDeployError(`${options.name} has no readable deployment token; deploy again with omega deploy --local-docker.`);
  const query = new URLSearchParams({ status: DEPLOYMENT_RUN_STATUSES.join(","), limit: String(limit), offset: String(offset) });
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`http://127.0.0.1:${boot.port}/studio/v1/runs?${query}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new LocalDeployError(`${options.name}'s runtime is not answering on port ${boot.port}: its container is stopped or still starting. Check omega deploy status --local-docker.`);
  }
  if (!response.ok) throw new LocalDeployError(`${options.name}'s runtime answered ${response.status} for its run index.`);
  let body: unknown;
  try { body = await response.json(); } catch { throw new LocalDeployError(`${options.name}'s runtime answered a run index that is not JSON.`); }
  const rows = own(body, "runs"), nextOffset = own(body, "nextOffset");
  if (!Array.isArray(rows) || !(nextOffset === null || (typeof nextOffset === "number" && Number.isSafeInteger(nextOffset) && nextOffset > offset))) throw new LocalDeployError(`${options.name}'s runtime answered an invalid run index.`);
  const runs = rows.map((row): DeploymentRunRecord => {
    const status = own(row, "status"), runId = own(row, "id"), created = own(row, "createdAt"), ended = own(row, "updatedAt"), thread = own(row, "threadId");
    if (typeof runId !== "string" || typeof created !== "string" || typeof ended !== "string" || !(DEPLOYMENT_RUN_STATUSES as readonly unknown[]).includes(status)
      || !(thread === null || thread === undefined || typeof thread === "string")) throw new LocalDeployError(`${options.name}'s runtime answered a run the history cannot show.`);
    return { runId, threadId: thread ?? null, replica: 0, status: status as DeploymentRunRecord["status"], createdAt: created, updatedAt: ended };
  });
  return { schemaVersion: "1", runs, nextCursor: nextOffset === null ? null : `o${nextOffset}` };
}
