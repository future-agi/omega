// The Postgres run store of a local Docker deployment (`omega deploy --local-docker --run-store postgres`): one concern.
// The deployer starts ONE Postgres container per deployment, `<prefix>-<name>-pg`, with its own named volume
// `<prefix>-<name>-pgdata`, on the deployment's network (`<prefix>-<name>-net`) and with no published port. Serve reaches it
// through OMEGA_STUDIO_RUN_STORE_URL, passed the way every secret is: by name, its value in docker's own environment.
// All three resources carry the deployment's labels and owner, so teardown finds them without a record and treats the
// volume exactly as it treats the run store volume (removed with the data, kept by --keep-data). The password is
// generated once, kept beside the serve token file (0600) and never printed, recorded or put in an argument.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MASK_KEY_ENV, mintStudioMaskKey, parseStudioMaskKey } from "@omega/studio";
import { mintServeToken } from "../serve/token.js";
import { dockerOk, type DockerRunner } from "./docker-runner.js";
import { LABELS, labelArgs, LocalDeployError, recordDirectory, type LocalDeploymentRecord } from "./local-record.js";

/** The run store a local deployment can use. */
export type LocalRunStoreKind = "sqlite" | "postgres";
/** `--run-store`: where the deployment keeps its runs. Absent means the deployment's recorded store, else sqlite. */
export interface LocalRunStore { readonly kind: LocalRunStoreKind }

/** The Postgres image CI already pins for its own Postgres service (Debian 16, by digest). */
export const POSTGRES_IMAGE = "postgres:16.15-bookworm@sha256:0ea6700a3b4f0ae6ce746519073558aed4d88a79d8d07622a9a644946c7319c4";
/** The environment variable serve reads its Postgres run store URL from. */
export const RUN_STORE_URL_ENV = "OMEGA_STUDIO_RUN_STORE_URL";
const POSTGRES_USER = "omega", POSTGRES_DB = "omega", POSTGRES_PORT = 5432;
const POSTGRES_DATA_DIR = "/var/lib/postgresql/data";
const POSTGRES_PASSWORD_ENV = "POSTGRES_PASSWORD";
const POSTGRES_READY_POLL_MS = 500;

export interface LocalPostgresNames { readonly container: string; readonly volume: string; readonly network: string }

export function localPostgresNames(prefix: string, name: string): LocalPostgresNames {
  const repository = `${prefix}-${name}`;
  return { container: `${repository}-pg`, volume: `${repository}-pgdata`, network: `${repository}-net` };
}

/** Why a `runStore` option is refused, or undefined. Read before any Docker call. */
export function runStoreProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const kind = value !== null && typeof value === "object" && Object.hasOwn(value, "kind") ? (value as LocalRunStore).kind : undefined;
  return kind === "sqlite" || kind === "postgres" ? undefined : "--run-store must be sqlite or postgres.";
}

/** The store a record was deployed with (records from before the option are sqlite). */
export function recordedRunStore(record: LocalDeploymentRecord | undefined): LocalRunStoreKind {
  return record !== undefined && Object.hasOwn(record, "runStore") && record.runStore === "postgres" ? "postgres" : "sqlite";
}

/**
 * The store this deploy uses: the one asked for, else the deployment's own. Changing a deployment's store would strand its
 * runs in the old one, so an existing deployment (one with a record) refuses it, before anything changes.
 */
export function resolveRunStore(requested: LocalRunStore | undefined, record: LocalDeploymentRecord | undefined, name: string): LocalRunStoreKind {
  const problem = runStoreProblem(requested);
  if (problem !== undefined) throw new LocalDeployError(problem);
  const recorded = recordedRunStore(record);
  const asked = requested === undefined ? undefined : requested.kind;
  if (asked !== undefined && record !== undefined && asked !== recorded) {
    throw new LocalDeployError(`${name} keeps its runs in ${recorded}; changing its run store to ${asked} is refused because a run store migration is out of scope. ` +
      `Deploy without --run-store, or tear it down (omega deploy teardown --local-docker --name ${name}) and deploy again.`);
  }
  return asked ?? recorded;
}

/** The record fields a postgres deployment adds: the store and the Postgres container's name, never the URL or password. */
export function runStoreRecordFields(kind: LocalRunStoreKind, prefix: string, name: string): Pick<LocalDeploymentRecord, "runStore" | "postgresContainer"> | Record<string, never> {
  return kind === "postgres" ? { runStore: "postgres" as const, postgresContainer: localPostgresNames(prefix, name).container } : {};
}

export function postgresPasswordFileOf(projectRoot: string, name: string): string {
  return path.join(recordDirectory(projectRoot, name), "postgres-password");
}

/** The deployment's Postgres password: read from its file, or generated (32 random bytes, base64url) and kept there with mode 0600. */
export function ensurePostgresPassword(projectRoot: string, name: string): string {
  const file = postgresPasswordFileOf(projectRoot, name);
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(existing)) return existing;
    throw new LocalDeployError(`The Postgres password file ${file} does not hold a generated password; remove it only if the deployment has no Postgres data to keep.`);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  const password = mintServeToken();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${password}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
  return password;
}

export function maskKeyFileOf(projectRoot: string, name: string): string {
  return path.join(recordDirectory(projectRoot, name), "mask-key");
}

/**
 * The deployment's mask key (studio runs/postgres-secret-masks.ts): read from its file, or minted once (32 random bytes, hex) and kept
 * there with mode 0600. Every revision of the deployment gets the same key, by env name only; the run store never holds it.
 */
export function ensureMaskKey(projectRoot: string, name: string): string {
  const file = maskKeyFileOf(projectRoot, name);
  try {
    const existing = readFileSync(file, "utf8").trim();
    try { parseStudioMaskKey(existing); } catch {
      throw new LocalDeployError(`The mask key file ${file} does not hold a generated key; remove it only if the deployment has no runs to keep.`);
    }
    return existing;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  const key = mintStudioMaskKey();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
  return key;
}

/**
 * The URL serve gets; it holds the password, so it travels only in docker's environment. Its sslmode is stated, as the
 * run store requires (disable: the database is reachable only on this deployment's own docker network).
 */
export function runStoreUrl(password: string, postgresContainer: string): string {
  return `postgres://${POSTGRES_USER}:${password}@${postgresContainer}:${POSTGRES_PORT}/${POSTGRES_DB}?sslmode=disable`;
}

/** What serve's container needs for a postgres deployment: the network to join and its URL by value (named, never an argument). */
export function runStoreServe(kind: LocalRunStoreKind, root: string, prefix: string, name: string):
  { readonly network: string | undefined; readonly secrets: Readonly<Record<string, string>> } {
  if (kind !== "postgres") return { network: undefined, secrets: {} };
  const names = localPostgresNames(prefix, name);
  // The mask key rides with the URL: every container start that gets the run store gets the deployment's key, by env name only.
  return { network: names.network, secrets: { [RUN_STORE_URL_ENV]: runStoreUrl(ensurePostgresPassword(root, name), names.container), [MASK_KEY_ENV]: ensureMaskKey(root, name) } };
}

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line !== "");

/**
 * Makes sure the deployment's network, pgdata volume and Postgres container exist and the database accepts connections:
 * creates what is missing (labelled with the deployment and its owner), starts a stopped container, and leaves a running one
 * alone, so a redeploy reuses the same container and volume. A foreign container, volume or network under these names is refused.
 */
export async function ensureLocalPostgres(options: {
  readonly docker: DockerRunner; readonly root: string; readonly prefix: string; readonly name: string; readonly owner: string;
  readonly timeoutMs: number; readonly log: (line: string) => void;
}): Promise<void> {
  const { docker, root, prefix, name, owner, log } = options;
  const names = localPostgresNames(prefix, name);
  const labels = labelArgs(prefix, name, { [LABELS.owner]: owner });
  const password = ensurePostgresPassword(root, name);
  const exists = async (kind: "network" | "volume" | "container", resource: string) =>
    lines(await dockerOk(docker, kind === "container" ? ["container", "ls", "--all", "--filter", `name=${resource}`, "--format", "{{.Names}}"]
      : [kind, "ls", "--filter", `name=${resource}`, "--format", "{{.Name}}"])).includes(resource);
  const owned = async (kind: "network" | "volume" | "container", resource: string) => {
    const format = kind === "container" ? "{{json .Config.Labels}}" : "{{json .Labels}}";
    const found: unknown = JSON.parse(await dockerOk(docker, [kind, "inspect", "--format", format, resource]));
    const field = (key: string) => found !== null && typeof found === "object" ? (found as Record<string, unknown>)[key] : undefined;
    if (field(LABELS.owner) !== owner || field(LABELS.prefix) !== prefix || field(LABELS.name) !== name) {
      throw new LocalDeployError(`Docker ${kind} ${resource} is not owned by this project and deployment, so it cannot hold its Postgres run store. Pass a distinct --name or --prefix.`);
    }
  };
  if (!await exists("network", names.network)) await dockerOk(docker, ["network", "create", ...labels, names.network]);
  else await owned("network", names.network);
  // A redeploy finds the database's volume as it left it: it is created only when absent, so a managed cutover never touches it.
  if (!await exists("volume", names.volume)) await dockerOk(docker, ["volume", "create", ...labels, names.volume]);
  await owned("volume", names.volume);
  if (!await exists("container", names.container)) {
    log(`Starting the Postgres run store ${names.container}`);
    await dockerOk(docker, [
      "run", "--detach", "--name", names.container, ...labels, "--restart", "unless-stopped", "--network", names.network,
      "--volume", `${names.volume}:${POSTGRES_DATA_DIR}`,
      "--env", `POSTGRES_USER=${POSTGRES_USER}`, "--env", `POSTGRES_DB=${POSTGRES_DB}`, "--env", POSTGRES_PASSWORD_ENV,
      "--health-cmd", `pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}`, "--health-interval", "2s", "--health-timeout", "5s", "--health-retries", "30",
      POSTGRES_IMAGE
    ], { env: { [POSTGRES_PASSWORD_ENV]: password } });
  } else {
    await owned("container", names.container);
    const running = (await dockerOk(docker, ["container", "inspect", "--format", "{{.State.Running}}", names.container])).trim() === "true";
    if (!running) { log(`Starting the stopped Postgres run store ${names.container}`); await dockerOk(docker, ["start", names.container]); }
  }
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    const health = (await docker(["container", "inspect", "--format", "{{.State.Health.Status}}", names.container])).stdout.trim();
    if (health === "healthy") return;
    if (Date.now() >= deadline) throw new LocalDeployError(`The Postgres run store ${names.container} did not become healthy (${health === "" ? "no health status" : health}).`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(POSTGRES_READY_POLL_MS, Math.max(1, deadline - Date.now()))));
  }
}
