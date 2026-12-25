// `omega deploy rotate-token --local-docker`: a new access token for a local deployment. The container holds only the
// token's digest, read once from its env at start, and Docker cannot change a container's env in place: so the live
// revision is served again by a NEW container through the existing paths, never a new orchestration. Unmanaged: the
// rollback path for the live revision (rollbackLocked, same revision). Managed: the managed restore path
// (restorePreviousBoot, a fenced bootstrap of the live revision from its own configuration). The platform credential
// digest (OMEGA_PLATFORM_CREDENTIAL_DIGEST) and the platform token digest (OMEGA_SERVE_PLATFORM_TOKEN_DIGEST) are independent
// of the token, so both paths keep them as the live container has them.
import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STUDIO_PROJECT_MANIFEST_FILE } from "@omega/studio-protocol";
import { mintServeToken, PLATFORM_CREDENTIAL_DIGEST_ENV, REVISION_CONTROL_DIGEST_ENV, SERVE_PLATFORM_TOKEN_DIGEST_ENV, serveTokenDigest } from "../serve/token.js";
import { dockerOk, spawnDocker, type DockerRunner } from "./docker-runner.js";
import { CONTAINER_STOP_TIMEOUT_S } from "./dockerfile.js";
import { assertLocalNamespaceOwner, managedBootProven, readTokenFile } from "./local-docker-ops.js";
import { LiveRevisionUnproven, PORT_RELEASE_MS, refuseUnprovenReuse, restorePreviousBoot, rollbackLocked } from "./local-docker.js";
import { deployEnvNameProblem } from "./protocol.js";
import { controlField } from "./revision-control-client.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LocalDeployError, localRecordGeneration, readLocalRecord, recordDrainTimeoutS, revisionEnvironment, tokenFileOf, withLocalLifecycle } from "./local-record.js";
import { revisionNamesProvenHere } from "./local-docker-proof.js";
import { revisionSecretsProven } from "./local-revision-mac.js";
import { localStartCommand } from "./local-runtime-stop.js";

/** The options for rotating the bearer token of a local Docker deployment. */
export interface LocalRotateTokenOptions {
  readonly projectPath: string;
  readonly name: string;
  readonly prefix?: string | undefined;
  readonly docker?: DockerRunner | undefined;
  readonly healthTimeoutMs?: number | undefined;
  readonly portReleaseMs?: number | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

/** What a rotation reports: where the new token is, never the token. */
export interface LocalRotateToken {
  readonly name: string;
  readonly revision: number;
  readonly url: string;
  readonly container: string;
  readonly tokenFile: string;
  readonly managed: boolean;
}

/** Replace the token file atomically (same directory, 0600, rename): a reader sees the old token or the new one. */
function writeTokenAtomically(file: string, token: string): void {
  const temporary = path.join(path.dirname(file), `.token-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, `${token}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

/** The platform's digests in a container's env (`NAME=value` pairs; the last one of a name wins), by name. */
function platformDigestsIn(env: readonly string[]): Record<string, string> {
  return Object.fromEntries(env.map((item): [string, string] => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)])
    .filter(([name]) => name === PLATFORM_CREDENTIAL_DIGEST_ENV || name === SERVE_PLATFORM_TOKEN_DIGEST_ENV));
}

/**
 * Refuses a new token whose digest equals a platform digest the container keeps: the server would not start
 * with the two equal. A fixed reason that names no value; checked before anything changes.
 */
function refuseEqualPlatformDigest(token: string, platform: Readonly<Record<string, string>>): void {
  for (const [name, digest] of Object.entries(platform)) if (digest.trim().toLowerCase() === serveTokenDigest(token)) {
    throw new LocalDeployError(`The new access token's digest equals ${name}; the token was not rotated and nothing was changed. Run the command again.`);
  }
}

/**
 * The managed boot a rotation stops is the record's containerId, and a record can be copied or planted: its id can name ANY container
 * (a database the user runs by hand). So before that id reaches docker stop (or anything else that changes it) it must be a full Docker
 * id whose container carries this deployment's labels: managed by local-docker, this prefix and name, this project's owner (as
 * assertLocalNamespaceOwner derives it) and the live revision. Refused otherwise with fixed text that names nothing from the record.
 */
async function refuseUnprovenManagedBoot(docker: DockerRunner, id: unknown, owner: string, prefix: string, name: string, revision: number): Promise<void> {
  const refuse = (): never => {
    throw new LiveRevisionUnproven(`The token of ${name} was not rotated: the managed container recorded for live revision ${revision} cannot be verified as this deployment's (its recorded id is not a full Docker id, or that container's labels do not name this project, deployment and revision), so it is not stopped and nothing was changed. Revision ${revision} keeps serving. Deploy again with omega deploy --local-docker.`, revision);
  };
  if (!await managedBootProven(docker, id, owner, prefix, name, revision)) refuse();
}

/**
 * Rotates the deployment's access token: --yes is the caller's (the CLI's) check. Refused before anything changes when
 * nothing is live, the deployment is stopped, the prefix differs, the token file holds no token or the new token's digest
 * equals the platform credential digest. The platform credential digest carries over unchanged. On failure the old
 * token file is written back and the old revision serves again with the old token, then the error is thrown.
 */
export async function rotateLocalDockerToken(options: LocalRotateTokenOptions): Promise<LocalRotateToken> {
  const config = Object.assign(Object.create(null), options) as LocalRotateTokenOptions;
  if (typeof config.name !== "string") throw new LocalDeployError("rotate-token needs the deployment's name.");
  const resolved = path.resolve(config.projectPath), name = config.name;
  const root = path.basename(resolved) === STUDIO_PROJECT_MANIFEST_FILE ? path.dirname(resolved) : resolved;
  const log = config.log ?? (() => undefined), docker = config.docker ?? spawnDocker();
  return withLocalLifecycle(root, name, "deploy", async () => {
    const record = readLocalRecord(root, name);
    if (record === undefined || record.current === null) throw new LocalDeployError(`${name} has no live revision to rotate the token of; deploy it with omega deploy --local-docker.`);
    if (record.stopped != null) throw new LocalDeployError(`${name} is stopped; start it with ${localStartCommand(record.stopped)}, then rotate its token.`);
    if (record.prefix !== (config.prefix ?? DEFAULT_RESOURCE_PREFIX)) throw new LocalDeployError(`${name} was deployed with prefix ${record.prefix}; pass --prefix ${record.prefix}.`);
    if (record.pendingBootstrap !== undefined || record.pendingCutover !== undefined || record.retiring != null) {
      throw new LocalDeployError(`${name} has a deploy to settle first; run omega deploy --local-docker, then rotate its token.`);
    }
    const tokenFile = tokenFileOf(root, name), previous = readTokenFile(tokenFile);
    if (previous === undefined) throw new LocalDeployError(`${name} has no readable access token at ${tokenFile}; deploy it again to make one.`);
    const revision = record.current, live = record.revisions.find((item) => item.revision === revision);
    if (live === undefined) throw new LocalDeployError(`${name} has no record of its live revision ${revision}; deploy it again.`);
    const url = `http://127.0.0.1:${record.port}`, timeoutMs = config.healthTimeoutMs ?? 60_000, releaseMs = config.portReleaseMs ?? PORT_RELEASE_MS;
    const result = (container: string, managed: boolean): LocalRotateToken => ({ name, revision, url, container, tokenFile, managed });
    const envOf = async (args: string[]): Promise<string[]> => {
      const parsed: unknown = JSON.parse(await dockerOk(docker, args));
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string" && item.includes("="))) throw new LocalDeployError(`Docker did not report the configuration of revision ${revision}; nothing was changed.`);
      return parsed as string[];
    };

    if (record.managed !== undefined) {
      // Managed: stop the live boot by id (it drains), then the restore path boots the live revision from that boot's own
      // configuration with the new token's digest, fenced by the admission generation; the old boot is removed once it is consumed.
      // That configuration keeps the platform credential digest; a new token whose digest equals it is refused before the stop.
      const owner = await assertLocalNamespaceOwner(docker, root, record.prefix, name, record), oldId = record.managed.containerId;
      await refuseUnprovenManagedBoot(docker, oldId, owner, record.prefix, name, revision);
      // The restore below starts the live entry's recorded image with the volume and the old boot's whole environment: that entry is
      // proven this machine's own (its image name, its MAC, its image's labels incl. owner) before the stop, as restart proves it.
      const liveEntry = record.revisions.find((item) => item.revision === revision);
      if (liveEntry === undefined) throw new LiveRevisionUnproven(`The token of ${name} was not rotated: revision ${revision} has no recorded entry, so nothing was stopped.`, revision);
      await refuseUnprovenReuse(docker, root, name, record.prefix, liveEntry, "rotate");
      const next = mintServeToken();
      refuseEqualPlatformDigest(next, platformDigestsIn(await envOf(["container", "inspect", "--format", "{{json .Config.Env}}", oldId])));
      const restore = (token: string) => restorePreviousBoot(docker, root, name, oldId, owner, token,
        readLocalRecord(root, name)!.managed!.receipt.committedAdmissionGeneration, releaseMs, timeoutMs, { generation: localRecordGeneration(readLocalRecord(root, name)) });
      log(`Stopping revision ${revision} (it drains: in-flight runs get ${recordDrainTimeoutS(record) ?? CONTAINER_STOP_TIMEOUT_S} s)`);
      await dockerOk(docker, ["stop", "--time", String(recordDrainTimeoutS(record) ?? CONTAINER_STOP_TIMEOUT_S), oldId]);
      writeTokenAtomically(tokenFile, next);
      try {
        await restore(readTokenFile(tokenFile)!);
      } catch (error) {
        writeTokenAtomically(tokenFile, previous);
        const why = error instanceof Error ? error.message : String(error);
        const back = await restore(previous).then(() => ` Revision ${revision} is serving again with the old token.`,
          (again: unknown) => ` Revision ${revision} could not be started again (${again instanceof Error ? again.message : String(again)}); the old token is kept. Deploy again.`);
        throw new LocalDeployError(`The token of ${name} was not rotated: revision ${revision} did not start with the new token: ${why}${back}`);
      }
      log(`Revision ${revision} serves the new token at ${url}`);
      return result(live.container, true);
    }

    // Unmanaged: the live revision serves again with its recorded settings, so its entry must be this machine's own (its secrets MAC
    // verifies, whatever the number of names, and Docker holds it as this project's) before the token or anything else changes. A fixed
    // sentence otherwise: nothing from the record is named or run. A revision recorded before settings were recorded carries none.
    if (revisionEnvironment(live) !== undefined && !(revisionSecretsProven({ projectRoot: root, name, revision: live }) && await revisionNamesProvenHere({ projectRoot: root, name, revision, docker }))) {
      throw new LiveRevisionUnproven(`Revision ${revision} of ${name} cannot be verified as written on this machine (its record's signature is missing or does not match), so its recorded settings are not run; the token was not rotated and nothing was changed. Revision ${revision} keeps serving. Deploy again with omega deploy --local-docker.`, revision);
    }
    // Unmanaged: the live container's settings and secrets carry over (read by id; the image's own env and the token
    // variables the deployment sets itself, the token digest among them, are not carried), values through docker's environment only.
    // The platform's digests are reserved too, yet independent of the token: they carry over unchanged, beside the secrets.
    const inspected: unknown = JSON.parse(await dockerOk(docker, ["container", "inspect", "--format", '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}', live.container]));
    const containerId = controlField(inspected, "id"), labels = controlField(inspected, "labels");
    if (typeof containerId !== "string" || !/^[0-9a-f]{64}$/.test(containerId) || controlField(labels, LABELS.name) !== name ||
      controlField(labels, LABELS.prefix) !== record.prefix || controlField(labels, LABELS.revision) !== String(revision)) {
      throw new LocalDeployError(`${live.container} is not revision ${revision} of ${name}; nothing was changed.`);
    }
    const imageEnv = new Set(await envOf(["image", "inspect", "--format", "{{json .Config.Env}}", live.image]));
    const containerEnv = await envOf(["container", "inspect", "--format", "{{json .Config.Env}}", containerId]);
    const secrets: Record<string, string> = Object.create(null);
    for (const pair of containerEnv) {
      const key = pair.slice(0, pair.indexOf("="));
      if (!imageEnv.has(pair) && key !== REVISION_CONTROL_DIGEST_ENV && deployEnvNameProblem(key) === undefined) secrets[key] = pair.slice(pair.indexOf("=") + 1);
    }
    // One the image itself sets reaches the new container from the image; only a value the container was given is carried.
    const platform = platformDigestsIn(containerEnv), carried = platformDigestsIn(containerEnv.filter((pair) => !imageEnv.has(pair)));
    const next = mintServeToken();
    refuseEqualPlatformDigest(next, platform);
    writeTokenAtomically(tokenFile, next);
    try {
      const served = await rollbackLocked({ projectPath: root, name, revision, prefix: record.prefix, docker, secrets, healthTimeoutMs: timeoutMs,
        portReleaseMs: releaseMs, log, carriedPlatformDigests: carried }, root, name, true);
      log(`Revision ${revision} serves the new token at ${served.url}`);
      return result(served.container, false);
    } catch (error) {
      writeTokenAtomically(tokenFile, previous);
      throw error;
    }
  });
}
